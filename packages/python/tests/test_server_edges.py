"""Failure and boundary cases for lifecycle orchestration."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
from fastapi import FastAPI
from test_server import FakeAdapter, client, create, fixture

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona.config import load_personas
from ixylor_persona.testing import FakeProviderAdapter

FIXTURES = Path(__file__).parent / "personas"


async def _brain(ctx: BrainContext) -> AsyncIterator[str]:
    yield "ok"


def test_empty_persona_list_rejected() -> None:
    with pytest.raises(ValueError, match="personas"):
        PersonaServer(
            personas=[],
            brain=_brain,
            public_base_url="https://host",
            brain_secret="secret",
            adapters={},
        )


def test_missing_anam_llm_id_explains_setup() -> None:
    with pytest.raises(ValueError, match="setup"):
        PersonaServer(
            personas=FIXTURES,
            brain=_brain,
            public_base_url="https://host",
            brain_secret="secret",
            anam_api_key="key",
            tavus_api_key="key",
            tavus_callback_secret="callback",
        )


def test_nonpositive_brain_keepalive_rejected() -> None:
    with pytest.raises(ValueError, match="brain_keepalive_seconds"):
        PersonaServer(
            personas=FIXTURES,
            brain=_brain,
            public_base_url="https://host",
            brain_secret="secret",
            adapters={"anam": FakeAdapter("anam"), "tavus": FakeAdapter("tavus")},
            brain_keepalive_seconds=0,
        )


def test_server_builds_real_adapters_and_warns_in_dev_mode(
    caplog: pytest.LogCaptureFixture,
) -> None:
    with caplog.at_level(logging.WARNING, logger="ixylor_persona"):
        server = PersonaServer(
            personas=FIXTURES,
            brain=_brain,
            public_base_url="https://host",
            brain_secret="secret",
            anam_api_key="anam",
            tavus_api_key="tavus",
            tavus_callback_secret="callback",
            anam_llm_id="llm",
            dev_mode=True,
        )
    assert "anam" in server._adapters and "tavus" in server._adapters
    assert any(getattr(record, "event", None) == "dev_mode.enabled" for record in caplog.records)


@pytest.mark.asyncio
async def test_failover_wrong_source_returns_409() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "tavus", "reason": "wrong"}
        )
    assert result.status_code == 409


@pytest.mark.asyncio
async def test_failover_target_start_failure_returns_502() -> None:
    app, _, _, tavus, _, _ = fixture()
    tavus.fail = True
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "anam", "reason": "stall"}
        )
    assert result.status_code == 502


@pytest.mark.asyncio
async def test_end_unknown_session_returns_404() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        result = await c.post("/persona/sessions/missing/end")
    assert result.status_code == 404


@pytest.mark.asyncio
async def test_get_unknown_session_returns_404() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        result = await c.get("/persona/sessions/missing")
    assert result.status_code == 404


@pytest.mark.asyncio
async def test_get_active_session_returns_state() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.get(f"/persona/sessions/{sid}")
    assert result.status_code == 200
    assert result.json()["id"] == sid and result.json()["status"] == "active"


@pytest.mark.asyncio
async def test_client_transcript_route_stores_untrusted_source() -> None:
    app, server, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(
            f"/persona/sessions/{sid}/transcript",
            json={"turns": [{"role": "user", "text": "spoken", "provider": "anam"}]},
        )
    session = await server.store.get(sid)
    assert result.status_code == 200
    assert session and session.history[-1].source == "client"


@pytest.mark.asyncio
async def test_authorize_hook_rejection_returns_401() -> None:
    app, server, _, _, _, _ = fixture()

    async def reject(request: object) -> None:
        return None

    server._authorize = reject
    async with client(app) as c:
        result = await c.post("/persona/sessions", json={"persona": "coach"})
    assert result.status_code == 401


def test_from_env_requires_public_url_and_brain_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PERSONA_PUBLIC_BASE_URL", raising=False)
    monkeypatch.delenv("PERSONA_BRAIN_SECRET", raising=False)
    with pytest.raises(ValueError, match="PERSONA_PUBLIC_BASE_URL"):
        PersonaServer.from_env(personas=FIXTURES, brain=_brain)


@pytest.mark.asyncio
async def test_webhook_non_object_json_returns_400() -> None:
    app, _, _, _, _, _ = fixture()
    raw = b"[]"
    signature = hmac.new(b"callback", raw, hashlib.sha256).hexdigest()
    async with client(app) as c:
        result = await c.post(
            "/persona/webhooks/tavus", content=raw, headers={"X-Tavus-Signature": signature}
        )
    assert result.status_code == 400


@pytest.mark.asyncio
async def test_provider_stop_failure_logs_error_and_ends_session(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, anam, _, _, _ = fixture()
    provider_id = "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19"

    async def fail_stop(identifier: str) -> None:
        raise RuntimeError("stop failed")

    anam.stop = fail_stop  # type: ignore[method-assign]
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        async with client(app) as c:
            sid = (await create(c))["session_id"]
            await c.post(
                f"/persona/sessions/{sid}/provider-session",
                json={"provider": "anam", "provider_session_id": provider_id},
            )
            result = await c.post(f"/persona/sessions/{sid}/end")
    # A failed stop is never reported as done: the session stays billable and tracked.
    assert result.status_code == 200 and result.json()["stop"] == "pending"
    assert any(getattr(r, "event", None) == "provider.stop.failed" for r in caplog.records)
    session = await server.store.get(str(sid))
    assert session and session.needs_cleanup and session.attempts[0].stop_state == "failed"
    assert session.attempts[0].ended_at is None and anam.stopped == []
    del anam.stop  # the provider recovers; the sweeper retries the real stop
    await server.sweep()
    assert anam.stopped == [provider_id]
    session = await server.store.get(str(sid))
    assert session and not session.needs_cleanup and session.attempts[0].stop_state == "confirmed"


@pytest.mark.asyncio
async def test_anam_transcript_background_failure_is_logged(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, anam, _, _, _ = fixture()

    async def fail_fetch(identifier: str):
        raise RuntimeError("transcript unavailable")

    anam.fetch_transcript = fail_fetch
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        async with client(app) as c:
            sid = (await create(c))["session_id"]
            await c.post(
                f"/persona/sessions/{sid}/provider-session",
                json={
                    "provider": "anam",
                    "provider_session_id": "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19",
                },
            )
            await c.post(f"/persona/sessions/{sid}/end")
            await asyncio.gather(*server._background_tasks)
    assert any(getattr(r, "event", None) == "provider.transcript.failed" for r in caplog.records)


@pytest.mark.asyncio
async def test_sweeper_leaves_known_active_conversation_running() -> None:
    persona = load_personas(FIXTURES)[0]
    persona.failover.order = ["tavus"]
    adapter = FakeProviderAdapter("tavus")
    server = PersonaServer(
        personas=[persona],
        brain=_brain,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={"tavus": adapter},
    )
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with client(app) as c:
        await create(c)
        await server.sweep()
        assert not adapter.stopped


@pytest.mark.asyncio
async def test_lifespan_survives_initial_orphan_sweep_failure(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, _, _, _, _ = fixture()

    async def fail_once() -> None:
        raise RuntimeError("provider unavailable")

    server._sweep_orphans = fail_once
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        async with server.lifespan(app):
            assert len(server._loop_tasks) == 2
    assert any(getattr(r, "event", None) == "sweeper.initial.failed" for r in caplog.records)


@pytest.mark.asyncio
async def test_background_loop_continues_after_work_failure() -> None:
    _, server, _, _, _, _ = fixture()
    count = 0

    async def work() -> None:
        nonlocal count
        count += 1
        if count == 1:
            raise RuntimeError("transient")

    task = asyncio.create_task(server._run_loop(0, work))
    while count < 2:
        await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert count >= 2
