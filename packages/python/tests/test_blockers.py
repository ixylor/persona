"""Regression tests for the release blockers found in independent review 1 (B1–B7).

Each test asserts the provider-side effect (which ids were stopped, or that nothing was),
not only the SDK's own records.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal

import httpx
import pytest
from fastapi import FastAPI

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona.config import Persona, ProviderName
from ixylor_persona.models import Session, TranscriptTurn
from ixylor_persona.webhooks import verify_signature

FIXTURES = Path(__file__).parent / "personas"
ANAM_ID = "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19"
FOREIGN_ANAM_ID = "9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4"


class Clock:
    """Mutable wall clock."""

    def __init__(self) -> None:
        self.now = datetime(2026, 12, 19, 12, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


class Provider:
    """Scriptable provider boundary that records every stop and ownership check."""

    def __init__(self, name: ProviderName) -> None:
        self.name: ProviderName = name
        self.stopped: list[str] = []
        self.owned: dict[str, str] = {}  # provider id -> our session id
        self.attempt_of: dict[str, str] = {}  # provider id -> attempt key (default: latest)
        self.latest_key: dict[str, str | None] = {}
        self.stop_failures = 0
        self.stop_error: Exception = httpx.ConnectError("down")
        self.verify_error: Exception | None = None
        self.start_gate: asyncio.Event | None = None
        self.started: list[str] = []
        self.started_personas: list[Persona] = []
        self.counter = 0

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        if self.start_gate is not None:
            await self.start_gate.wait()
        self.started_personas.append(persona)
        self.latest_key[session.id] = session.attempt_key()
        self.counter += 1
        if self.name == "anam":
            return {"type": "anam", "session_token": f"tok{self.counter}"}
        identifier = f"c{self.counter}"
        self.started.append(identifier)
        self.owned[identifier] = session.id
        return {
            "type": "tavus",
            "conversation_id": identifier,
            "room_url": f"https://daily/{identifier}",
            "meeting_token": "mt",
        }

    async def stop(self, provider_session_id: str) -> None:
        if self.stop_failures > 0:
            self.stop_failures -= 1
            raise self.stop_error
        self.stopped.append(provider_session_id)

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        if self.verify_error is not None:
            raise self.verify_error
        return self.owned.get(provider_session_id) == session_id

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        if self.verify_error is not None:
            raise self.verify_error
        if self.owned.get(provider_session_id) != session_id:
            return None
        return self.attempt_of.get(provider_session_id) or self.latest_key.get(session_id)

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None:
        return None

    async def list_active(self) -> list[dict[str, object]]:
        return []

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]:
        return "failover"


async def _brain(ctx: BrainContext) -> AsyncIterator[str]:
    yield "ok"


def build(
    clock: Clock | None = None, **kwargs: object
) -> tuple[FastAPI, PersonaServer, Provider, Provider]:
    anam, tavus = Provider("anam"), Provider("tavus")
    options: dict[str, object] = {
        "personas": FIXTURES,
        "brain": _brain,
        "public_base_url": "https://host",
        "brain_secret": "brain-secret",
        "tavus_callback_secret": "callback-secret",
        "adapters": {"anam": anam, "tavus": tavus},
        "clock": clock or Clock(),
    }
    options.update(kwargs)
    server = PersonaServer(**options)  # type: ignore[arg-type]
    server._stop_retry_delays = (0.0, 0.0, 0.0)
    app = FastAPI()
    app.include_router(server.router, prefix="/persona")
    return app, server, anam, tavus


def http(app: FastAPI) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


async def create(c: httpx.AsyncClient) -> dict[str, object]:
    response = await c.post("/persona/sessions", json={"persona": "coach"})
    assert response.status_code == 200, response.text
    body: dict[str, object] = response.json()
    # Later session routes need the per-session capability token (H1).
    c.headers["Authorization"] = f"Bearer {body['client_token']}"
    return body


async def register(c: httpx.AsyncClient, sid: str, provider_id: str) -> httpx.Response:
    return await c.post(
        f"/persona/sessions/{sid}/provider-session",
        json={"provider": "anam", "provider_session_id": provider_id},
    )


# --- B7: blank secrets ---------------------------------------------------------------


@pytest.mark.parametrize("secret", ["", "   "])
def test_blank_brain_secret_is_rejected(secret: str) -> None:
    with pytest.raises(ValueError, match="brain_secret"):
        build(brain_secret=secret)


def test_real_tavus_requires_callback_secret() -> None:
    with pytest.raises(ValueError, match="tavus_callback_secret"):
        PersonaServer(
            personas=FIXTURES,
            brain=_brain,
            public_base_url="https://host",
            brain_secret="brain-secret",
            tavus_api_key="key",
            anam_api_key="key",
            anam_llm_id="llm",
        )


def test_empty_webhook_secret_never_verifies() -> None:
    import hashlib
    import hmac

    body = b'{"event_type":"system.shutdown"}'
    forged = hmac.new(b"", body, hashlib.sha256).hexdigest()
    assert verify_signature(body, forged, "") is False


@pytest.mark.asyncio
async def test_webhook_route_disabled_without_callback_secret() -> None:
    app, _, _, _ = build(tavus_callback_secret="")
    async with http(app) as c:
        response = await c.post("/persona/webhooks/tavus", content=b"{}")
    assert response.status_code == 404


# --- B1/B3: provider-id registration -------------------------------------------------


@pytest.mark.asyncio
async def test_foreign_anam_id_is_rejected_and_never_stopped() -> None:
    app, _, anam, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        anam.owned[FOREIGN_ANAM_ID] = "ps_" + "f" * 26  # another session's / app's id
        response = await register(c, sid, FOREIGN_ANAM_ID)
        await c.post(f"/persona/sessions/{sid}/end")
    assert response.status_code == 403
    assert anam.stopped == []


@pytest.mark.asyncio
async def test_owned_anam_id_is_bound_and_stopped_on_end() -> None:
    app, _, anam, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        anam.owned[ANAM_ID] = sid
        assert (await register(c, sid, ANAM_ID)).status_code == 200
        assert (await register(c, sid, ANAM_ID)).status_code == 200  # idempotent
        await c.post(f"/persona/sessions/{sid}/end")
    assert anam.stopped == [ANAM_ID]


@pytest.mark.asyncio
async def test_binding_is_immutable() -> None:
    app, _, anam, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        other = "11111111-2222-4333-8444-555555555555"
        anam.owned[ANAM_ID] = sid
        anam.owned[other] = sid
        await register(c, sid, ANAM_ID)
        response = await register(c, sid, other)
        await c.post(f"/persona/sessions/{sid}/end")
    assert response.status_code == 409
    assert anam.stopped == [ANAM_ID]


@pytest.mark.asyncio
async def test_malformed_anam_id_is_rejected_before_any_provider_call() -> None:
    app, _, anam, _ = build()
    anam.verify_error = AssertionError("must not be called")
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        response = await register(c, sid, "../sessions/other")
    assert response.status_code == 422
    assert anam.stopped == []


@pytest.mark.asyncio
async def test_tavus_ids_are_never_taken_from_the_browser() -> None:
    app, _, _, tavus = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        response = await c.post(
            f"/persona/sessions/{sid}/provider-session",
            json={"provider": "tavus", "provider_session_id": "c999"},
        )
    assert response.status_code == 409
    assert tavus.stopped == []


@pytest.mark.asyncio
async def test_unverifiable_id_returns_503_so_client_retries() -> None:
    app, _, anam, _ = build()
    anam.verify_error = httpx.ConnectError("anam down")
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        response = await register(c, sid, ANAM_ID)
    assert response.status_code == 503
    assert anam.stopped == []


@pytest.mark.asyncio
async def test_late_id_after_end_is_verified_and_stopped() -> None:
    app, _, anam, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await c.post(f"/persona/sessions/{sid}/end")
        anam.owned[ANAM_ID] = sid
        response = await register(c, sid, ANAM_ID)
    assert response.status_code == 200
    assert anam.stopped == [ANAM_ID]


@pytest.mark.asyncio
async def test_late_id_for_earlier_attempt_after_failover_is_stopped() -> None:
    app, _, anam, tavus = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await c.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "anam", "reason": "start_failed"},
        )
        anam.owned[ANAM_ID] = sid
        response = await register(c, sid, ANAM_ID)
        await c.post(f"/persona/sessions/{sid}/end")
    assert response.status_code == 200
    assert anam.stopped == [ANAM_ID]
    assert tavus.stopped == ["c1"]


# --- B2: stops count only when confirmed ---------------------------------------------


@pytest.mark.asyncio
async def test_failed_stop_is_retried_until_confirmed() -> None:
    app, server, _, tavus = build()
    async with http(app) as c:
        sid = str(await create_tavus(c, server))
        tavus.stop_failures = 5  # 3 in-request retries fail, sweeper retries later
        response = await c.post(f"/persona/sessions/{sid}/end")
        assert response.json() == {"ok": True, "stop": "pending"}
        assert tavus.stopped == []
        session = await server.store.get(sid)
        assert session is not None and session.attempts[-1].ended_at is None
        await server.sweep()
        assert tavus.stopped == ["c1"]
        session = await server.store.get(sid)
        assert session is not None and session.attempts[-1].ended_at is not None
        again = await c.post(f"/persona/sessions/{sid}/end")
    assert again.json() == {"ok": True, "stop": "confirmed"}


@pytest.mark.asyncio
async def test_unconfirmed_stop_counts_against_budget() -> None:
    app, server, _, tavus = build(max_concurrent_sessions=1)
    async with http(app) as c:
        sid = await create_tavus(c, server)
        tavus.stop_failures = 3
        await c.post(f"/persona/sessions/{sid}/end")
        blocked = await c.post("/persona/sessions", json={"persona": "coach"})
        await server.sweep()
        allowed = await c.post("/persona/sessions", json={"persona": "coach"})
    assert blocked.status_code == 429
    assert allowed.status_code == 200


@pytest.mark.asyncio
async def test_stop_retry_inside_request_recovers_from_transient_error() -> None:
    app, server, _, tavus = build()
    async with http(app) as c:
        sid = await create_tavus(c, server)
        tavus.stop_failures = 1
        response = await c.post(f"/persona/sessions/{sid}/end")
    assert response.json() == {"ok": True, "stop": "confirmed"}
    assert tavus.stopped == ["c1"]


@pytest.mark.asyncio
async def test_failover_retries_unconfirmed_stop_of_previous_attempt() -> None:
    app, server, _anam, tavus = build()
    persona = server.personas["coach"]
    persona.failover.order = ["tavus", "anam"]
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        tavus.stop_failures = 3
        await c.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "tavus", "reason": "media_stall"},
        )
        assert tavus.stopped == []
        await server.sweep()
        await c.post(f"/persona/sessions/{sid}/end")
    assert tavus.stopped == ["c1"]


# --- B5: start serialized with watchdog and end --------------------------------------


@pytest.mark.asyncio
async def test_slow_start_is_not_killed_by_watchdog_and_session_stays_usable() -> None:
    clock = Clock()
    app, server, _, tavus = build(clock)
    server.personas["coach"].failover.order = ["tavus", "anam"]
    tavus.start_gate = asyncio.Event()
    async with http(app) as c:
        pending = asyncio.create_task(c.post("/persona/sessions", json={"persona": "coach"}))
        await asyncio.sleep(0)
        clock.now += timedelta(seconds=31)
        sweep = asyncio.create_task(server.sweep())
        await asyncio.sleep(0)
        tavus.start_gate.set()
        response = await pending
        await sweep
        sid = response.json()["session_id"]
        c.headers["Authorization"] = f"Bearer {response.json()['client_token']}"
        state = (await c.get(f"/persona/sessions/{sid}")).json()
    assert response.status_code == 200
    assert state["status"] == "active"
    assert tavus.stopped == []


@pytest.mark.asyncio
async def test_end_during_start_compensates_the_started_provider_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app, server, _, tavus = build()
    server.personas["coach"].failover.order = ["tavus", "anam"]
    tavus.start_gate = asyncio.Event()
    # The browser only learns its token from the grant; fix it so /end can race the start.
    monkeypatch.setattr("ixylor_persona.server.secrets.token_urlsafe", lambda _: "k" * 43)
    async with http(app) as c:
        c.headers["Authorization"] = "Bearer " + "k" * 43
        pending = asyncio.create_task(c.post("/persona/sessions", json={"persona": "coach"}))
        for _ in range(5):
            await asyncio.sleep(0)
        session = next(iter(await server.store.list_active()))
        ending = asyncio.create_task(c.post(f"/persona/sessions/{session.id}/end"))
        await asyncio.sleep(0)
        tavus.start_gate.set()
        created = await pending
        ended = await ending
    assert created.status_code == 200
    assert ended.status_code == 200
    assert tavus.stopped == ["c1"]


# --- B6: absolute deadline -------------------------------------------------------------


@pytest.mark.asyncio
async def test_grant_carries_deadline_and_remaining_allowance() -> None:
    clock = Clock()
    app, server, _, _ = build(clock)
    cap = server.personas["coach"].max_session_seconds
    async with http(app) as c:
        grant = await create(c)
    assert grant["max_session_seconds"] == cap
    assert grant["deadline_at"] == (clock.now + timedelta(seconds=cap)).isoformat()


@pytest.mark.asyncio
async def test_failover_grant_and_provider_cap_use_only_remaining_time() -> None:
    clock = Clock()
    app, server, _, tavus = build(clock)
    cap = server.personas["coach"].max_session_seconds
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        clock.now += timedelta(seconds=100)
        grant = (
            await c.post(
                f"/persona/sessions/{sid}/failover",
                json={"from_provider": "anam", "reason": "start_failed"},
            )
        ).json()
    assert grant["max_session_seconds"] == cap - 100
    assert tavus.started_personas[-1].max_session_seconds == cap - 100


@pytest.mark.asyncio
async def test_failover_refused_when_session_time_is_used_up() -> None:
    clock = Clock()
    app, server, _, tavus = build(clock)
    cap = server.personas["coach"].max_session_seconds
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        clock.now += timedelta(seconds=cap - 5)
        response = await c.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "anam", "reason": "server_closed"},
        )
    assert response.status_code == 409
    assert response.json()["detail"]["error"] == "deadline_reached"
    assert tavus.started == []


@pytest.mark.asyncio
async def test_sweeper_ends_sessions_past_deadline() -> None:
    clock = Clock()
    app, server, _, tavus = build(clock, heartbeat_timeout_seconds=10_000)
    async with http(app) as c:
        sid = await create_tavus(c, server)
        clock.now += timedelta(seconds=server.personas["coach"].max_session_seconds + 1)
        await server.sweep()
        state = (await c.get(f"/persona/sessions/{sid}")).json()
    assert state["status"] == "ended"
    assert tavus.stopped == ["c1"]


async def create_tavus(c: httpx.AsyncClient, server: PersonaServer) -> str:
    server.personas["coach"].failover.order = ["tavus", "anam"]
    return str((await create(c))["session_id"])
