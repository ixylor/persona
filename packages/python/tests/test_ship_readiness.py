"""Lifespan, admission limits, and provider cleanup regressions."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
from collections.abc import AsyncIterator, Awaitable, Mapping
from datetime import timedelta
from types import MappingProxyType, SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import FastAPI, Request
from test_review2 import ID_A, ID_B, Clock, build, create, register, switch

from ixylor_persona import PersonaServer
from ixylor_persona.brains.anthropic import AnthropicBrain
from ixylor_persona.brains.azure_openai import AzureOpenAIBrain
from ixylor_persona.brains.google import GoogleBrain
from ixylor_persona.models import Session
from ixylor_persona.store import InMemoryStore

SESSIONS = "/persona/sessions"


def _http(app: FastAPI) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def test_create_requires_running_lifespan(caplog: pytest.LogCaptureFixture) -> None:
    _, server, anam, _, _ = build()
    app = FastAPI()
    app.include_router(server.router, prefix="/persona")
    async with _http(app) as client:
        for _ in range(2):
            refused = await client.post(SESSIONS, json={"persona": "coach"})
            assert refused.status_code == 503
            assert refused.json()["error"] == "server_not_started"
            assert "lifespan=server.lifespan" in refused.json()["message"]
        assert anam.counter == 0
    events = [record for record in caplog.records if record.levelname == "ERROR"]
    assert [record.event for record in events] == ["server.not_started"]


async def test_create_works_with_installed_lifespan() -> None:
    _, server, _, tavus, _ = build(order=["tavus"])
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with app.router.lifespan_context(app), _http(app) as client:
        await create(client)
    assert tavus.stopped == ["c1"]


@pytest.mark.parametrize(("size", "status"), [(8192, 200), (8193, 422)])
async def test_create_metadata_limits_serialized_utf8_bytes(size: int, status: int) -> None:
    app, server, _, _, _ = build(order=["tavus"])
    # The JSON object adds eight ASCII bytes around its UTF-8 value.
    value = "é" * ((size - 8) // 2) + "x" * (size % 2)
    async with server.lifespan(app), _http(app) as client:
        response = await client.post(SESSIONS, json={"persona": "coach", "metadata": {"x": value}})
    assert response.status_code == status


@pytest.mark.parametrize(
    ("count", "length", "status"), [(50, 4000, 200), (51, 1, 422), (1, 4001, 422)]
)
async def test_transcript_request_caps(count: int, length: int, status: int) -> None:
    app, server, _, _, _ = build(order=["tavus"])
    turns = [{"role": "user", "provider": "tavus", "text": "x" * length}] * count
    async with server.lifespan(app), _http(app) as client:
        sid = (await create(client))["session_id"]
        response = await client.post(f"{SESSIONS}/{sid}/transcript", json={"turns": turns})
    assert response.status_code == status


async def test_in_memory_history_keeps_the_last_500_turns() -> None:
    app, server, _, _, _ = build(order=["tavus"])
    async with server.lifespan(app), _http(app) as client:
        sid = (await create(client))["session_id"]
        for start in range(0, 501, 50):
            turns = [
                {"role": "user", "provider": "tavus", "text": str(i)}
                for i in range(start, min(start + 50, 501))
            ]
            assert (
                await client.post(f"{SESSIONS}/{sid}/transcript", json={"turns": turns})
            ).is_success
        history = (await client.get(f"{SESSIONS}/{sid}")).json()["history"]
    assert [turn["text"] for turn in history] == [str(i) for i in range(1, 501)]


@pytest.mark.parametrize(("size", "status"), [(256 * 1024, 200), (256 * 1024 + 1, 413)])
async def test_webhook_limits_actual_body_bytes(size: int, status: int) -> None:
    app, _, _, _, _ = build()
    raw = (b"{}" if status == 200 else b"??") + b" " * (size - 2)

    async def chunks() -> AsyncIterator[bytes]:
        yield raw[: 128 * 1024]
        yield raw[128 * 1024 :]

    async with _http(app) as client:
        response = await client.post(
            "/persona/webhooks/tavus",
            content=chunks(),
            headers={
                "X-Tavus-Signature": hmac.new(b"callback-secret", raw, hashlib.sha256).hexdigest()
            },
        )
    assert response.status_code == status


@pytest.mark.parametrize("option", ["max_switches_per_session", "max_sessions_per_user"])
def test_new_server_limits_must_be_positive(option: str) -> None:
    with pytest.raises(ValueError, match=option):
        build(**{option: 0})


async def test_manual_switch_limit_defaults_to_three() -> None:
    app, server, _, tavus, _ = build(max_concurrent_sessions=8)
    async with server.lifespan(app), _http(app) as client:
        sid = str((await create(client))["session_id"])
        for source, target in [("anam", "tavus"), ("tavus", "anam"), ("anam", "tavus")]:
            assert (await switch(client, sid, source, target)).status_code == 200
        # An idempotent replay can still get the already-issued grant.
        assert (await switch(client, sid, "anam", "tavus")).status_code == 200
        refused = await switch(client, sid, "tavus", "anam")
        assert tavus.stopped == ["c1"]
    assert refused.status_code == 429
    assert refused.json()["detail"]["error"] == "switch_limit_reached"


async def test_automatic_failover_still_works_after_manual_limit() -> None:
    app, server, anam, tavus, _ = build(order=["tavus", "anam"], max_switches_per_session=1)
    tavus.start_errors.append(RuntimeError("unavailable"))
    async with server.lifespan(app), _http(app) as client:
        sid = str((await create(client))["session_id"])
        assert (await switch(client, sid, "anam", "tavus")).status_code == 200
        response = await client.post(
            f"{SESSIONS}/{sid}/failover", json={"from_provider": "tavus", "reason": "stall"}
        )
    assert response.status_code == 200
    assert len(anam.keys) == 2


async def test_per_user_admission_reserves_before_provider_start() -> None:
    class YieldingStore(InMemoryStore):
        async def create(self, session: Session) -> None:
            await asyncio.sleep(0)
            await super().create(session)

    async def authorize(request: Request) -> Mapping[str, object]:
        return MappingProxyType({"user_id": request.headers.get("X-User", 42)})

    clock = Clock()
    app, server, _, tavus, _ = build(
        clock=clock,
        order=["tavus"],
        authorize=authorize,
        max_sessions_per_user=1,
        max_concurrent_sessions=5,
        store=YieldingStore(clock=clock),
    )
    tavus.start_gate = start_gate = asyncio.Event()
    async with server.lifespan(app), _http(app) as client:
        requests = [
            asyncio.create_task(
                client.post(SESSIONS, json={"persona": "coach"}, headers={"X-User": "one"})
            )
            for _ in range(2)
        ]
        try:
            done, _ = await asyncio.wait(requests, timeout=1, return_when=asyncio.FIRST_COMPLETED)
        finally:
            start_gate.set()
            results = await asyncio.gather(*requests)
        assert len(done) == 1
        refused = done.pop().result()
        assert refused.status_code == 429
        assert refused.json()["error"] == "user_session_limit"
        granted = next(response for response in results if response is not refused)
        assert granted.status_code == 200
        assert (
            await client.post(SESSIONS, json={"persona": "coach"}, headers={"X-User": "two"})
        ).is_success
        for _ in range(2):
            assert (await client.post(SESSIONS, json={"persona": "coach"})).is_success
        grant = granted.json()
        assert (
            await client.post(
                f"{SESSIONS}/{grant['session_id']}/end",
                headers={"Authorization": f"Bearer {grant['client_token']}"},
            )
        ).is_success
        assert (
            await client.post(SESSIONS, json={"persona": "coach"}, headers={"X-User": "one"})
        ).is_success


async def test_authorize_timeout_returns_503(monkeypatch: pytest.MonkeyPatch) -> None:
    async def authorize(request: Request) -> dict[str, object]:
        await asyncio.Future()
        return {}

    wait_for = asyncio.wait_for

    async def expire(awaitable: Awaitable[object], timeout: float) -> object:
        assert timeout == 10
        return await wait_for(awaitable, 0)

    app, server, anam, _, _ = build(authorize=authorize)
    async with server.lifespan(app), _http(app) as client:
        with monkeypatch.context() as patch:
            patch.setattr(asyncio, "wait_for", expire)
            response = await wait_for(client.post(SESSIONS, json={"persona": "coach"}), 1)
    assert response.status_code == 503
    assert response.json()["error"] == "authorize_timeout"
    assert anam.counter == 0


async def test_user_limit_is_reported_when_the_global_budget_is_also_full() -> None:
    async def authorize(request: Request) -> dict[str, object]:
        return {"user_id": "one"}

    app, server, _, _, _ = build(
        order=["tavus"], authorize=authorize, max_sessions_per_user=1, max_concurrent_sessions=1
    )
    async with server.lifespan(app), _http(app) as client:
        await create(client)
        refused = await client.post(SESSIONS, json={"persona": "coach"})
    assert refused.status_code == 429
    assert refused.json()["error"] == "user_session_limit"


async def test_non_ascii_brain_bearer_is_unauthorized() -> None:
    app, _, _, _, _ = build()
    async with _http(app) as client:
        response = await client.post(
            "/persona/brain/chat/completions", headers=[(b"Authorization", b"Bearer \xe9")]
        )
    assert response.status_code == 401


async def test_initial_sweep_timeout_cancels_work_and_starts_watchdog(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    app, server, _, _, _ = build()
    cancelled = asyncio.Event()

    async def hung_sweep() -> None:
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    original = asyncio.wait_for

    async def expire_initial_sweep(awaitable, timeout):
        if timeout == 30:
            task = asyncio.create_task(awaitable)
            await asyncio.sleep(0)
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise TimeoutError
        return await original(awaitable, timeout)

    monkeypatch.setattr(server, "_sweep_orphans", hung_sweep)
    monkeypatch.setattr(asyncio, "wait_for", expire_initial_sweep)

    # An outer guard keeps a regression in the SDK from hanging the test.
    async def start() -> None:
        async with server.lifespan(app):
            assert cancelled.is_set()
            assert len(server._loop_tasks) == 2

    with caplog.at_level("ERROR"):
        await original(start(), 0.1)
    assert any(getattr(r, "error_class", None) == "TimeoutError" for r in caplog.records)


async def test_shutdown_cancels_transcript_fetch_before_closing_adapters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app, server, anam, _, _ = build()
    started = asyncio.Event()
    events: list[str] = []

    async def fetch(identifier: str) -> None:
        started.set()
        try:
            await asyncio.Future()
        finally:
            events.append("fetch cancelled")

    async def close() -> None:
        events.append("adapter closed")

    monkeypatch.setattr(anam, "fetch_transcript", fetch)
    server._owned_adapters.append(SimpleNamespace(name="anam", aclose=close))
    async with server.lifespan(app):
        server._schedule_anam_transcript("unused", ID_A)
        await started.wait()
    assert events == ["fetch cancelled", "adapter closed"]
    assert not server._background_tasks


async def test_shutdown_closes_builtin_sdk_clients() -> None:
    anthropic = AsyncMock()
    google = SimpleNamespace(aio=SimpleNamespace(aclose=AsyncMock()), close=Mock())
    azure = AsyncMock()
    brains = {
        "anthropic": AnthropicBrain(client=anthropic),
        "google": GoogleBrain(client=google, model="gemini"),
        "azure": AzureOpenAIBrain(
            client=azure, endpoint="https://host", deployment="d", api_version="v"
        ),
    }
    app, fixture_server, anam, tavus, _ = build()
    server = PersonaServer(
        personas=list(fixture_server.personas.values()),
        brains=brains,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={"anam": anam, "tavus": tavus},
    )
    async with server.lifespan(app):
        pass
    anthropic.close.assert_awaited_once()
    google.aio.aclose.assert_awaited_once()
    google.close.assert_called_once()
    azure.close.assert_awaited_once()


async def test_shutdown_calls_optional_custom_brain_aclose() -> None:
    async def brain(ctx):
        yield "yes"

    brain.aclose = AsyncMock()
    app, server, _, _, _ = build(brain=brain)
    async with server.lifespan(app):
        pass
    brain.aclose.assert_awaited_once()


async def test_anam_ownership_lookup_reuses_result_until_two_second_boundary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock()
    app, server, anam, _, _ = build(clock=clock)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def owned(provider_id: str, sid: str) -> None:
        entered.set()
        await release.wait()

    lookup = AsyncMock(side_effect=owned)
    monkeypatch.setattr(anam, "owned_attempt", lookup)
    async with server.lifespan(app), _http(app) as client:
        sid = str((await create(client))["session_id"])
        first = asyncio.create_task(register(client, sid, ID_A))
        await entered.wait()
        second = asyncio.create_task(register(client, sid, ID_A))
        release.set()
        assert [r.status_code for r in await asyncio.gather(first, second)] == [403, 403]
        assert (await register(client, sid, ID_B)).status_code == 503
        clock.now += timedelta(seconds=2)
        assert (await register(client, sid, ID_B)).status_code == 403
    assert [call.args for call in lookup.await_args_list] == [(ID_A, sid), (ID_B, sid)]
