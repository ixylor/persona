"""Regression tests for review-1 server findings H1–H5, H11–H16, M3, M4.

Each test asserts the real effect (provider calls made or not made, stored records,
HTTP codes), not only that code ran.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import AsyncIterator
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal

import httpx
import pytest
import respx
import yaml
from _asgi import asgi_client as http
from _live_keys import live_marker
from fastapi import FastAPI, Request
from pydantic import ValidationError
from starlette.responses import StreamingResponse

from ixylor_persona import BrainContext, PersonaServer, cli
from ixylor_persona.brain import BrainRuns, handle_brain
from ixylor_persona.config import Persona, ProviderName, load_personas
from ixylor_persona.models import Session, TranscriptTurn
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.base import AmbiguousStartError
from ixylor_persona.providers.tavus import TavusAdapter
from ixylor_persona.store import InMemoryStore
from ixylor_persona.webhooks import verify_signature

FIXTURES = Path(__file__).parent / "personas"
ANAM_ID = "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19"
BRAIN = "/persona/brain/chat/completions"
BRAIN_AUTH = {"Authorization": "Bearer brain-secret"}


class Clock:
    """Mutable wall clock."""

    def __init__(self) -> None:
        self.now = datetime(2026, 12, 19, 12, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


class Provider:
    """Scriptable provider boundary that records every start, stop and listing."""

    def __init__(self, name: ProviderName) -> None:
        self.name: ProviderName = name
        self.stopped: list[str] = []
        self.owned: dict[str, str] = {}
        self.latest_key: dict[str, str | None] = {}
        self.listed: list[dict[str, object]] = []
        self.list_error: Exception | None = None
        self.stop_errors: dict[str, Exception] = {}
        self.start_errors: list[Exception] = []
        self.stop_gate: asyncio.Event | None = None
        self.counter = 0

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        if self.start_errors:
            raise self.start_errors.pop(0)
        self.latest_key[session.id] = session.attempt_key()
        self.counter += 1
        if self.name == "anam":
            return {"type": "anam", "session_token": f"tok{self.counter}"}
        identifier = f"c{self.counter}"
        self.owned[identifier] = session.id
        return {
            "type": "tavus",
            "conversation_id": identifier,
            "room_url": f"https://daily/{identifier}",
            "meeting_token": "mt",
        }

    async def stop(self, provider_session_id: str) -> None:
        if self.stop_gate is not None:
            await self.stop_gate.wait()
        if provider_session_id in self.stop_errors:
            raise self.stop_errors[provider_session_id]
        self.stopped.append(provider_session_id)

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        return self.owned.get(provider_session_id) == session_id

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        if self.owned.get(provider_session_id) != session_id:
            return None
        return self.latest_key.get(session_id)

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None:
        return None

    async def list_active(self) -> list[dict[str, object]]:
        if self.list_error is not None:
            raise self.list_error
        return list(self.listed)

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]:
        return "failover"


async def _ok_brain(ctx: BrainContext) -> AsyncIterator[str]:
    yield "Hello"
    yield " world"


def build(
    clock: Clock | None = None, *, order: list[ProviderName] | None = None, **kwargs: object
) -> tuple[FastAPI, PersonaServer, Provider, Provider]:
    anam, tavus = Provider("anam"), Provider("tavus")
    personas = load_personas(FIXTURES)
    if order is not None:
        personas[0].failover.order = order
    options: dict[str, object] = {
        "personas": personas,
        "brain": _ok_brain,
        "public_base_url": "https://host",
        "brain_secret": "brain-secret",
        "tavus_callback_secret": "callback-secret",
        "adapters": {"anam": anam, "tavus": tavus},
        "clock": clock or Clock(),
    }
    options.update(kwargs)
    server = PersonaServer(**options)  # type: ignore[arg-type]
    server._stop_retry_delays = (0.0,)
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    return app, server, anam, tavus


async def create(c: httpx.AsyncClient) -> tuple[str, str]:
    response = await c.post("/persona/sessions", json={"persona": "coach"})
    assert response.status_code == 200, response.text
    return str(response.json()["session_id"]), str(response.json()["client_token"])


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def brain_body(sid: str, user: str = "Hi") -> dict[str, object]:
    return {
        "model": "m",
        "stream": True,
        "messages": [
            {"role": "system", "content": f"placeholder {live_marker(sid)}"},
            {"role": "user", "content": user},
        ],
    }


def events(caplog: pytest.LogCaptureFixture) -> list[object]:
    return [getattr(r, "event", None) for r in caplog.records]


# --- H1: per-session capability token ---------------------------------------------------


@pytest.mark.asyncio
async def test_create_returns_client_token_and_stores_only_its_hash() -> None:
    app, server, _, _ = build(order=["tavus"])
    async with http(app) as c:
        sid, token = await create(c)
    session = await server.store.get(sid)
    assert session is not None and len(token) >= 40
    assert session.client_token_hash == hashlib.sha256(token.encode()).hexdigest()
    assert token not in repr(session)


ROUTES: list[tuple[str, str, dict[str, object] | None]] = [
    ("POST", "heartbeat", None),
    ("POST", "failover", {"from_provider": "tavus", "reason": "manual"}),
    ("POST", "provider-session", {"provider": "anam", "provider_session_id": ANAM_ID}),
    ("POST", "transcript", {"turns": []}),
    ("POST", "end", None),
    ("GET", "", None),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("method", "route", "body"), ROUTES)
@pytest.mark.parametrize("token", [None, "wrong-token-value"])
async def test_session_routes_reject_missing_or_wrong_token_without_side_effects(
    method: str, route: str, body: dict[str, object] | None, token: str | None
) -> None:
    clock = Clock()
    app, server, anam, tavus = build(clock, order=["tavus", "anam"])
    async with http(app) as c:
        sid, _ = await create(c)
        clock.now += timedelta(seconds=5)
        url = f"/persona/sessions/{sid}" + (f"/{route}" if route else "")
        headers = bearer(token) if token else {}
        result = await c.request(method, url, json=body, headers=headers)
        assert result.status_code == 401 and result.json()["detail"] == {"error": "unauthorized"}
        session = await server.store.get(sid)
        assert session and session.status == "active" and len(session.attempts) == 1
        assert session.last_heartbeat_at == clock.now - timedelta(seconds=5)
        assert tavus.stopped == [] and anam.counter == 0


@pytest.mark.asyncio
async def test_token_of_another_session_cannot_end_it() -> None:
    app, server, _, tavus = build(order=["tavus"])
    async with http(app) as c:
        _sid_a, token_a = await create(c)
        sid_b, _ = await create(c)
        result = await c.post(f"/persona/sessions/{sid_b}/end", headers=bearer(token_a))
        assert result.status_code == 401
        session = await server.store.get(sid_b)
        assert session and session.status == "active" and tavus.stopped == []


@pytest.mark.asyncio
async def test_end_accepts_token_in_text_plain_beacon_body() -> None:
    app, _server, _, tavus = build(order=["tavus"])
    async with http(app) as c:
        sid, token = await create(c)
        result = await c.post(
            f"/persona/sessions/{sid}/end",
            content=json.dumps({"client_token": token}),
            headers={"Content-Type": "text/plain;charset=UTF-8"},
        )
    assert result.status_code == 200 and result.json() == {"ok": True, "stop": "confirmed"}
    assert tavus.stopped == ["c1"]


@pytest.mark.asyncio
@pytest.mark.parametrize("content", [b"", b"not json", b'{"client_token": 5}', b"[1]"])
async def test_end_with_unusable_body_is_unauthorized(content: bytes) -> None:
    app, _, _, tavus = build(order=["tavus"])
    async with http(app) as c:
        sid, _ = await create(c)
        result = await c.post(f"/persona/sessions/{sid}/end", content=content)
        assert result.status_code == 401 and tavus.stopped == []


@pytest.mark.asyncio
async def test_get_never_returns_authorize_result() -> None:
    async def authorize(request: Request) -> dict[str, object]:
        return {"user_id": "u1", "claims": "server-only"}

    app, _, _, _ = build(order=["tavus"], authorize=authorize)
    async with http(app) as c:
        created = await c.post("/persona/sessions", json={"persona": "coach", "metadata": {"k": 1}})
        sid, token = created.json()["session_id"], created.json()["client_token"]
        state = await c.get(f"/persona/sessions/{sid}", headers=bearer(token))
    assert state.status_code == 200
    assert state.json()["metadata"] == {"k": 1}
    assert "server-only" not in state.text and "client_token" not in state.text


@pytest.mark.asyncio
async def test_failover_grant_keeps_the_same_token() -> None:
    app, _, _anam, tavus = build()
    async with http(app) as c:
        sid, token = await create(c)
        switched = await c.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "anam", "reason": "stall"},
            headers=bearer(token),
        )
        repeat = await c.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "anam", "reason": "stall"},
            headers=bearer(token),
        )
        ended = await c.post(f"/persona/sessions/{sid}/end", headers=bearer(token))
    assert switched.status_code == 200 and switched.json()["client_token"] == token
    assert repeat.json()["client_token"] == token
    assert ended.status_code == 200 and tavus.stopped == ["c1"]


@pytest.mark.asyncio
async def test_malformed_or_unknown_sid_is_404_and_allocates_no_lock() -> None:
    app, server, _, _ = build(order=["tavus"])
    async with http(app) as c:
        bad = await c.post("/persona/sessions/not-a-session/end", headers=bearer("x" * 43))
        unknown = await c.post("/persona/sessions/ps_" + "f" * 26 + "/end", headers=bearer("x"))
        no_token = await c.post("/persona/sessions/ps_" + "f" * 26 + "/heartbeat")
    assert bad.status_code == 404 and unknown.status_code == 404
    assert no_token.status_code == 401
    assert len(server._locks) == 0


# --- H2: ambiguous Tavus create ----------------------------------------------------------


@pytest.mark.asyncio
async def test_ambiguous_create_with_known_id_records_and_stops_it_then_falls_back() -> None:
    app, server, _anam, tavus = build(order=["tavus", "anam"])
    tavus.start_errors = [AmbiguousStartError("incomplete", "c9")]
    async with http(app) as c:
        created = await c.post("/persona/sessions", json={"persona": "coach"})
    assert created.status_code == 200 and created.json()["provider"] == "anam"
    assert tavus.stopped == ["c9"]
    session = await server.store.get(created.json()["session_id"])
    assert session is not None
    leaked = session.attempts[0]
    assert (leaked.provider, leaked.provider_session_id, leaked.stop_state) == (
        "tavus",
        "c9",
        "confirmed",
    )


@pytest.mark.asyncio
async def test_ambiguous_create_without_id_finds_owned_conversation_and_stops_it() -> None:
    app, server, _, tavus = build(order=["tavus", "anam"])
    tavus.start_errors = [AmbiguousStartError("timeout")]
    original = tavus.list_active

    async def list_with_created() -> list[dict[str, object]]:
        sid = next(iter(server.store._sessions))  # type: ignore[attr-defined]
        session = await server.store.get(sid)
        assert session is not None
        key = session.attempts[0].key
        tavus.listed = [
            {
                "provider_session_id": "c-ghost",
                "session_id": sid,
                "attempt_key": key,
                "created_at": None,
            },
            {"provider_session_id": "c-other", "session_id": "ps_" + "0" * 26, "attempt_key": key},
        ]
        return await original()

    tavus.list_active = list_with_created  # type: ignore[method-assign]
    async with http(app) as c:
        created = await c.post("/persona/sessions", json={"persona": "coach"})
    assert created.status_code == 200
    assert tavus.stopped == ["c-ghost"]  # never another session's conversation


@pytest.mark.asyncio
async def test_unconfirmed_compensation_stop_keeps_session_tracked_for_retry() -> None:
    app, server, _, tavus = build(order=["tavus"])
    tavus.start_errors = [AmbiguousStartError("incomplete", "c9")]
    tavus.stop_errors["c9"] = httpx.ConnectError("down")
    async with http(app) as c:
        created = await c.post("/persona/sessions", json={"persona": "coach"})
    assert created.status_code == 502
    (session,) = await server.store.list_active()
    assert session.needs_cleanup and session.attempts[0].stop_state == "failed"
    del tavus.stop_errors["c9"]
    await server.sweep()
    assert tavus.stopped == ["c9"] and not await server.store.list_active()


@pytest.mark.asyncio
async def test_listing_failure_during_compensation_is_logged_not_raised(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, _, _, tavus = build(order=["tavus", "anam"])
    tavus.start_errors = [AmbiguousStartError("timeout")]
    tavus.list_error = httpx.ConnectError("down")
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        async with http(app) as c:
            created = await c.post("/persona/sessions", json={"persona": "coach"})
    assert created.status_code == 502
    assert "provider.start.unreconciled" in events(caplog)


def _persona() -> Persona:
    return load_personas(FIXTURES)[0]


@pytest.mark.asyncio
@respx.mock
async def test_tavus_create_timeout_is_ambiguous() -> None:
    respx.post("https://tavusapi.com/v2/conversations").mock(side_effect=httpx.ReadTimeout("slow"))
    adapter = TavusAdapter("key", "secret", "cb", "https://host")
    with pytest.raises(AmbiguousStartError) as raised:
        await adapter.start(Session("ps_" + "a" * 26, _persona(), "tavus"), _persona())
    assert raised.value.provider_session_id is None
    assert adapter.classify_error(raised.value) == "failover"


@pytest.mark.asyncio
@respx.mock
async def test_tavus_connect_error_is_not_ambiguous() -> None:
    respx.post("https://tavusapi.com/v2/conversations").mock(
        side_effect=httpx.ConnectError("refused")
    )
    adapter = TavusAdapter("key", "secret", "cb", "https://host")
    with pytest.raises(httpx.ConnectError):
        await adapter.start(Session("ps_" + "a" * 26, _persona(), "tavus"), _persona())


@pytest.mark.asyncio
@respx.mock
@pytest.mark.parametrize(
    ("payload", "known"),
    [
        ({"conversation_id": "c9", "conversation_url": "https://daily/c9"}, "c9"),
        ({"conversation_id": "c9", "meeting_token": "mt"}, "c9"),
        ({"conversation_url": "https://daily/c9", "meeting_token": "mt"}, None),
        (["not", "an", "object"], None),
    ],
)
async def test_tavus_incomplete_create_reports_known_id(payload: object, known: str | None) -> None:
    respx.post("https://tavusapi.com/v2/conversations").mock(
        return_value=httpx.Response(200, json=payload)
    )
    adapter = TavusAdapter("key", "secret", "cb", "https://host")
    with pytest.raises(AmbiguousStartError) as raised:
        await adapter.start(Session("ps_" + "a" * 26, _persona(), "tavus"), _persona())
    assert raised.value.provider_session_id == known


@pytest.mark.asyncio
@respx.mock
async def test_tavus_create_invalid_json_is_ambiguous() -> None:
    respx.post("https://tavusapi.com/v2/conversations").mock(
        return_value=httpx.Response(200, content=b"<html>")
    )
    adapter = TavusAdapter("key", "secret", "cb", "https://host")
    with pytest.raises(AmbiguousStartError):
        await adapter.start(Session("ps_" + "a" * 26, _persona(), "tavus"), _persona())


# --- H3: Anam age from startTime ---------------------------------------------------------


def _anam_entry(identifier: str, sid: str, **times: str) -> dict[str, object]:
    return {
        "id": identifier,
        "clientLabel": "ixylor-persona",
        "personaConfig": {"systemPrompt": f"You are a voice avatar. [[psdk:{sid}]]"},
        "endTime": None,
        **times,
    }


@pytest.mark.asyncio
@respx.mock
async def test_anam_listing_reads_start_time_then_created_at() -> None:
    now = datetime(2026, 12, 19, 12, 0, tzinfo=UTC)
    route = respx.get("https://api.anam.ai/v1/sessions").mock(
        return_value=httpx.Response(
            200,
            json={
                "data": [
                    _anam_entry("a1", "ps_" + "1" * 26, startTime="2026-12-19T11:00:00.000Z"),
                    _anam_entry("a2", "ps_" + "2" * 26, createdAt="2026-12-19T11:30:00+00:00"),
                    _anam_entry("a3", "ps_" + "3" * 26),
                    _anam_entry("a4", "ps_" + "4" * 26, startTime="2026-12-19T08:00:00Z"),
                ],
                "meta": {"next": None},
            },
        )
    )
    listed = await AnamAdapter("key", "llm").list_active()
    ages = {item["provider_session_id"]: item["created_at"] for item in listed}
    assert ages == {
        "a1": datetime(2026, 12, 19, 11, 0, tzinfo=UTC),
        "a2": datetime(2026, 12, 19, 11, 30, tzinfo=UTC),
        "a3": None,  # unknown age: listed, but never auto-stopped by the sweeper
        "a4": now - timedelta(hours=4),  # active-only listing: no age cutoff
    }
    assert route.call_count == 1


@pytest.mark.asyncio
async def test_unknown_age_orphan_is_never_auto_stopped() -> None:
    _, server, anam, _ = build()
    anam.listed = [{"provider_session_id": ANAM_ID, "session_id": "ps_" + "9" * 26}]
    await server.sweep()
    assert anam.stopped == []


# --- H4: lifespan shutdown drain + owned clients -----------------------------------------


@pytest.mark.asyncio
async def test_lifespan_shutdown_ends_active_sessions_and_stops_providers() -> None:
    app, server, _, tavus = build(order=["tavus"])
    events_seen: list[tuple[str | None, str]] = []

    async def on_event(sid: str | None, kind: str) -> None:
        events_seen.append((sid, kind))

    server._on_event = on_event
    async with server.lifespan(app), http(app, lifespan=False) as c:
        sid, _ = await create(c)
    session = await server.store.get(sid)
    assert tavus.stopped == ["c1"]
    assert session and session.status == "ended" and session.attempts[0].end_reason == "shutdown"
    assert (sid, "ended") in events_seen and not await server.store.list_active()


@pytest.mark.asyncio
async def test_lifespan_shutdown_is_bounded_and_logs_what_is_left(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, _, tavus = build(order=["tavus"])
    server._shutdown_timeout_seconds = 0.05
    tavus.stop_gate = asyncio.Event()  # the provider never answers
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        async with server.lifespan(app), http(app, lifespan=False) as c:
            sid, _ = await create(c)
    incomplete = [
        r for r in caplog.records if getattr(r, "event", None) == "shutdown.drain.incomplete"
    ]
    assert incomplete and getattr(incomplete[0], "session_ids", None) == [sid]
    assert tavus.stopped == []


@pytest.mark.asyncio
async def test_lifespan_shutdown_closes_only_sdk_owned_http_clients() -> None:
    shared = httpx.AsyncClient()
    owned_server = PersonaServer(
        personas=FIXTURES,
        brain=_ok_brain,
        public_base_url="https://host",
        brain_secret="s",
        anam_api_key="k",
        anam_llm_id="llm",
        tavus_api_key="k",
        tavus_callback_secret="cb",
    )
    shared_server = PersonaServer(
        personas=FIXTURES,
        brain=_ok_brain,
        public_base_url="https://host",
        brain_secret="s",
        anam_api_key="k",
        anam_llm_id="llm",
        tavus_api_key="k",
        tavus_callback_secret="cb",
        http_client=shared,
    )
    for server in (owned_server, shared_server):
        server._sweep_orphans = _noop  # type: ignore[method-assign]
        async with server.lifespan(FastAPI()):
            pass
    assert all(a._client.is_closed for a in owned_server._owned_adapters)
    assert not shared.is_closed
    await shared.aclose()


async def _noop() -> None:
    return None


def test_readme_quickstart_installs_the_lifespan() -> None:
    readme = (Path(__file__).parents[1] / "README.md").read_text(encoding="utf-8")
    assert "FastAPI(lifespan=server.lifespan)" in readme
    assert "single" in readme.lower() and "worker" in readme.lower()


# --- H5: Anam token lifetime and unbound attempts ----------------------------------------


def test_anam_token_expires_after_anam_minimum() -> None:
    persona = _persona()
    body = AnamAdapter("key", "llm").token_body(Session("ps_" + "a" * 26, persona, "anam"), persona)
    assert body["expiresInSeconds"] == 120 and body["maxSessions"] == 1


@pytest.mark.asyncio
async def test_unbound_anam_attempt_counts_against_budget_until_abandoned() -> None:
    clock = Clock()
    app, server, _, _ = build(clock, order=["anam"], max_concurrent_sessions=1)
    async with http(app) as c:
        sid, token = await create(c)
        ended = await c.post(f"/persona/sessions/{sid}/end", headers=bearer(token))
        blocked = await c.post("/persona/sessions", json={"persona": "coach"})
        cap = server.personas["coach"].max_session_seconds
        clock.now += timedelta(seconds=120 + cap + 59)
        await server.sweep()
        still_blocked = await c.post("/persona/sessions", json={"persona": "coach"})
        clock.now += timedelta(seconds=2)
        await server.sweep()
        allowed = await c.post("/persona/sessions", json={"persona": "coach"})
    assert ended.json()["stop"] == "pending"
    assert blocked.status_code == 429 and still_blocked.status_code == 429
    assert allowed.status_code == 200


# --- H11–H14: brain generations -----------------------------------------------------------


def _request(body: bytes, disconnect: asyncio.Event | None = None) -> Request:
    sent = False

    async def receive() -> dict[str, object]:
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        if disconnect is not None and disconnect.is_set():
            return {"type": "http.disconnect"}
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request({"type": "http", "method": "POST", "path": "/", "headers": []}, receive)


async def _store(sid: str = "ps_" + "a" * 26) -> InMemoryStore:
    store = InMemoryStore()
    await store.create(Session(sid, _persona(), "anam"))
    return store


@pytest.mark.asyncio
async def test_upstream_timeout_is_a_brain_error_not_a_keepalive_loop() -> None:
    sid = "ps_" + "a" * 26
    store = await _store(sid)
    errors: list[str] = []
    calls = 0

    async def timing_out(ctx: BrainContext) -> AsyncIterator[str]:
        nonlocal calls
        calls += 1
        yield "par"
        raise TimeoutError("upstream LLM timed out")

    async def on_event(s: str, kind: str) -> None:
        errors.append(kind)

    response = await handle_brain(
        _request(json.dumps(brain_body(sid)).encode()),
        store,
        timing_out,
        on_event=on_event,
        keepalive_seconds=0.001,
    )
    assert isinstance(response, StreamingResponse)
    chunks = await asyncio.wait_for(_drain(response), timeout=2)
    assert chunks[-2:] == [chunks[-2], "data: [DONE]\n\n"] and '"stop"' in chunks[-2]
    assert chunks.count(": keepalive\n\n") <= 2  # never a hot loop
    assert errors == ["error"] and calls == 1
    session = await store.get(sid)
    assert session and session.history[-1].text == "par" and session.history[-1].interrupted


async def _drain(response: StreamingResponse) -> list[str]:
    return [str(part) async for part in response.body_iterator]


@pytest.mark.asyncio
async def test_concurrent_identical_requests_invoke_the_brain_once() -> None:
    gate = asyncio.Event()
    calls: list[list[dict[str, str]]] = []

    async def gated(ctx: BrainContext) -> AsyncIterator[str]:
        calls.append(list(ctx.messages))
        await gate.wait()
        yield "Hello"
        yield " world"

    app, server, _, _ = build(order=["tavus"], brain=gated)
    async with http(app) as c:
        sid, _ = await create(c)
        first = asyncio.create_task(c.post(BRAIN, json=brain_body(sid), headers=BRAIN_AUTH))
        while not calls:
            await asyncio.sleep(0)
        second = asyncio.create_task(c.post(BRAIN, json=brain_body(sid), headers=BRAIN_AUTH))
        await asyncio.sleep(0.01)
        gate.set()
        results = await asyncio.gather(first, second)
    assert len(calls) == 1
    for result in results:
        assert '"Hello"' in result.text and result.text.endswith("data: [DONE]\n\n")
    session = await server.store.get(sid)
    assert session and [(t.role, t.text) for t in session.history] == [
        ("user", "Hi"),
        ("assistant", "Hello world"),
    ]


@pytest.mark.asyncio
async def test_completed_answer_is_replayed_for_a_retry_inside_the_window() -> None:
    calls = 0

    async def counting(ctx: BrainContext) -> AsyncIterator[str]:
        nonlocal calls
        calls += 1
        yield "Hello world"

    app, server, _, _ = build(order=["tavus"], brain=counting)
    async with http(app) as c:
        sid, _ = await create(c)
        first = await c.post(BRAIN, json=brain_body(sid), headers=BRAIN_AUTH)
        retry = await c.post(BRAIN, json=brain_body(sid), headers=BRAIN_AUTH)
    assert calls == 1 and '"Hello world"' in retry.text
    assert first.text.count("Hello world") == retry.text.count("Hello world") == 1
    session = await server.store.get(sid)
    assert session and [t.role for t in session.history] == ["user", "assistant"]


@pytest.mark.asyncio
async def test_retry_after_interrupted_answer_sees_history_ending_with_the_user_turn() -> None:
    sid = "ps_" + "a" * 26
    store = await _store(sid)
    runs = BrainRuns()
    seen: list[list[dict[str, str]]] = []
    first_call = True

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        nonlocal first_call
        seen.append(list(ctx.messages))
        blocking, first_call = first_call, False
        yield "cut"
        if blocking:
            await asyncio.Event().wait()
        yield " full"

    response = await handle_brain(
        _request(json.dumps(brain_body(sid)).encode()), store, brain, runs=runs
    )
    assert isinstance(response, StreamingResponse)
    iterator = response.body_iterator
    await anext(iterator)
    assert "cut" in str(await anext(iterator))
    await iterator.aclose()  # the provider gave up and will retry
    retry = await handle_brain(
        _request(json.dumps(brain_body(sid)).encode()), store, brain, runs=runs
    )
    assert isinstance(retry, StreamingResponse)
    await _drain(retry)
    assert seen[1] == [{"role": "user", "content": "Hi"}]
    session = await store.get(sid)
    assert session and [(t.role, t.text, t.interrupted) for t in session.history] == [
        ("user", "Hi", False),
        ("assistant", "cut", True),
        ("assistant", "cut full", False),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("transition", ["failover", "end"])
async def test_transition_cancels_brain_and_keeps_answer_on_old_provider(
    transition: str,
) -> None:
    entered = asyncio.Event()
    closed = asyncio.Event()
    contexts: list[BrainContext] = []

    async def slow(ctx: BrainContext) -> AsyncIterator[str]:
        contexts.append(ctx)
        try:
            yield "partial"
            entered.set()
            await asyncio.Event().wait()
            yield "never"
        finally:
            closed.set()

    app, server, _, _ = build(brain=slow)
    async with http(app) as c:
        sid, token = await create(c)
        pending = asyncio.create_task(c.post(BRAIN, json=brain_body(sid), headers=BRAIN_AUTH))
        await asyncio.wait_for(entered.wait(), 2)
        if transition == "failover":
            switched = await c.post(
                f"/persona/sessions/{sid}/failover",
                json={"from_provider": "anam", "reason": "stall"},
                headers=bearer(token),
            )
            assert switched.status_code == 200
        else:
            assert (await c.post(f"/persona/sessions/{sid}/end", headers=bearer(token))).is_success
        streamed = await asyncio.wait_for(pending, 2)
    assert contexts[0].cancelled.is_set() and closed.is_set()
    assert streamed.text.endswith("data: [DONE]\n\n")
    session = await server.store.get(sid)
    assert session is not None
    answers = [t for t in session.history if t.role == "assistant"]
    assert [(t.text, t.provider, t.interrupted) for t in answers] == [("partial", "anam", True)]


@pytest.mark.asyncio
async def test_completion_after_failover_is_not_a_turn_of_the_new_provider() -> None:
    sid = "ps_" + "a" * 26
    store = await _store(sid)
    session = await store.get(sid)
    assert session is not None
    release = asyncio.Event()

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        yield "late"
        await release.wait()

    response = await handle_brain(_request(json.dumps(brain_body(sid)).encode()), store, brain)
    assert isinstance(response, StreamingResponse)
    iterator = response.body_iterator
    await anext(iterator)
    await anext(iterator)
    # A failover happens without the generation being cancelled (a racing switch).
    session.provider = "tavus"
    session.attempts.append(session.attempts[-1] if session.attempts else _attempt())
    release.set()
    rest = [str(part) async for part in iterator]
    assert rest[-1] == "data: [DONE]\n\n"
    stored = (await store.get(sid)).history[-1]  # type: ignore[union-attr]
    assert (stored.text, stored.provider, stored.interrupted) == ("late", "anam", True)


def _attempt():  # type: ignore[no-untyped-def]
    from ixylor_persona.models import Attempt

    return Attempt("tavus", "c1")


@pytest.mark.asyncio
async def test_failing_transcript_hook_does_not_prevent_persistence(
    caplog: pytest.LogCaptureFixture,
) -> None:
    sid = "ps_" + "a" * 26
    store = await _store(sid)
    seen_at_hook: list[int] = []

    async def hook(s: str, turn: TranscriptTurn) -> None:
        current = await store.get(sid)
        seen_at_hook.append(len(current.history) if current else -1)
        raise RuntimeError("app hook broke")

    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        response = await handle_brain(
            _request(json.dumps(brain_body(sid)).encode()), store, _ok_brain, on_transcript=hook
        )
        assert isinstance(response, StreamingResponse)
        chunks = await _drain(response)
        await asyncio.sleep(0.01)  # callbacks run in the background
    assert chunks[-1] == "data: [DONE]\n\n"
    session = await store.get(sid)
    assert session and [(t.role, t.text) for t in session.history] == [
        ("user", "Hi"),
        ("assistant", "Hello world"),
    ]
    assert seen_at_hook == [1, 2]  # each turn is persisted before its hook runs
    assert events(caplog).count("brain.hook.failed") == 2


@pytest.mark.asyncio
async def test_real_asgi_disconnect_with_async_store_keeps_interrupted_partial() -> None:
    class YieldingStore(InMemoryStore):
        async def append_turn(self, session_id: str, turn: TranscriptTurn) -> None:
            for _ in range(5):
                await asyncio.sleep(0)
            await super().append_turn(session_id, turn)

    clock = Clock()
    store = YieldingStore(clock=clock)

    async def stuck(ctx: BrainContext) -> AsyncIterator[str]:
        yield "partial"
        await asyncio.Event().wait()

    app, server, _, _ = build(clock, order=["tavus"], brain=stuck, store=store)
    async with http(app) as c:
        sid, _ = await create(c)
        body = json.dumps(brain_body(sid)).encode()
        disconnect = asyncio.Event()
        sent = False

        async def receive() -> dict[str, object]:
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            await disconnect.wait()
            return {"type": "http.disconnect"}

        async def send(message: dict[str, object]) -> None:
            if b"partial" in bytes(message.get("body", b"")):  # type: ignore[arg-type]
                disconnect.set()

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": BRAIN,
            "raw_path": BRAIN.encode(),
            "query_string": b"",
            "root_path": "",
            "headers": [(b"authorization", b"Bearer brain-secret"), (b"host", b"t")],
            "client": ("127.0.0.1", 1),
            "server": ("t", 80),
        }
        await asyncio.wait_for(app(scope, receive, send), 2)
        await server._runs.wait_idle()
        session = await store.get(sid)
        assert session and (session.history[-1].text, session.history[-1].interrupted) == (
            "partial",
            True,
        )


@pytest.mark.asyncio
async def test_custom_async_iterator_brain_is_closed() -> None:
    closed: list[bool] = []

    class Iterator:
        def __init__(self) -> None:
            self.sent = False

        def __aiter__(self) -> Iterator:
            return self

        async def __anext__(self) -> str:
            if self.sent:
                raise StopAsyncIteration
            self.sent = True
            return "x"

        async def aclose(self) -> None:
            closed.append(True)

    def brain(ctx: BrainContext) -> AsyncIterator[str]:
        return Iterator()

    sid = "ps_" + "a" * 26
    response = await handle_brain(
        _request(json.dumps(brain_body(sid)).encode()), await _store(sid), brain
    )
    assert isinstance(response, StreamingResponse)
    await _drain(response)
    assert closed == [True]


# --- H15: lock + re-read; webhook dedupe after success -----------------------------------


class DetachedStore(InMemoryStore):
    """Returns copies, like a database-backed store; ``gate`` pauses the next read."""

    def __init__(self, clock: Clock) -> None:
        super().__init__(clock=clock)
        self.gate: asyncio.Event | None = None

    async def get(self, session_id: str) -> Session | None:
        session = await super().get(session_id)
        copy = deepcopy(session)
        if self.gate is not None:
            gate, self.gate = self.gate, None
            await gate.wait()
        return copy

    async def update(self, session: Session) -> None:
        await super().update(deepcopy(session))


@pytest.mark.asyncio
async def test_delayed_heartbeat_never_revives_an_ended_session() -> None:
    clock = Clock()
    store = DetachedStore(clock=clock)
    app, _server, _, tavus = build(clock, order=["tavus"], store=store)
    async with http(app) as c:
        sid, token = await create(c)
        gate = asyncio.Event()
        # The token check reads once outside the lock; pause the re-read inside the lock.
        reads = 0
        original = store.get

        async def get(session_id: str) -> Session | None:
            nonlocal reads
            reads += 1
            if reads == 2:
                store.gate = gate
            return await original(session_id)

        store.get = get  # type: ignore[method-assign]
        beat = asyncio.create_task(
            c.post(f"/persona/sessions/{sid}/heartbeat", headers=bearer(token))
        )
        await asyncio.sleep(0.01)
        ending = asyncio.create_task(c.post(f"/persona/sessions/{sid}/end", headers=bearer(token)))
        await asyncio.sleep(0.01)
        gate.set()
        await asyncio.gather(beat, ending)
    session = await InMemoryStore.get(store, sid)
    assert session and session.status == "ended" and tavus.stopped == ["c1"]


@pytest.mark.asyncio
async def test_update_with_an_old_copy_keeps_turns_appended_since() -> None:
    store = InMemoryStore()
    sid = "ps_" + "a" * 26
    await store.create(Session(sid, _persona(), "anam"))
    stale = deepcopy(await store.get(sid))
    await store.append_turn(sid, TranscriptTurn("user", "hi", "anam", "brain"))
    assert stale is not None
    stale.status = "ended"
    await store.update(stale)
    current = await store.get(sid)
    assert current and current.status == "ended" and [t.text for t in current.history] == ["hi"]


class FlakyStore(InMemoryStore):
    """Fails the next ``update`` once."""

    fail_next = False

    async def update(self, session: Session) -> None:
        if self.fail_next:
            self.fail_next = False
            raise RuntimeError("storage down")
        await super().update(session)


@pytest.mark.asyncio
async def test_failed_webhook_processing_is_not_deduplicated() -> None:
    clock = Clock()
    store = FlakyStore(clock=clock)
    app, server, _, _ = build(clock, order=["tavus"], store=store)
    event = {"conversation_id": "c1", "event_type": "system.shutdown", "timestamp": "t1"}
    raw = json.dumps(event).encode()
    import hashlib as _h
    import hmac as _hm

    signature = _hm.new(b"callback-secret", raw, _h.sha256).hexdigest()
    assert verify_signature(raw, signature, "callback-secret")
    async with http(app, raise_errors=False) as c:
        sid, _ = await create(c)
        store.fail_next = True
        failed = await c.post(
            "/persona/webhooks/tavus", content=raw, headers={"X-Tavus-Signature": signature}
        )
        retried = await c.post(
            "/persona/webhooks/tavus", content=raw, headers={"X-Tavus-Signature": signature}
        )
    assert failed.status_code == 500 and retried.status_code == 200
    session = await store.get(sid)
    assert session and session.attempts[0].stop_state == "confirmed"
    assert "c1|system.shutdown|t1" in server._seen_webhooks


# --- H16: cleanup isolation ---------------------------------------------------------------


@pytest.mark.asyncio
async def test_sweeper_cleans_tavus_when_anam_listing_fails(
    caplog: pytest.LogCaptureFixture,
) -> None:
    clock = Clock()
    _, server, anam, tavus = build(clock)
    anam.list_error = httpx.ConnectError("anam outage")
    old = clock.now - timedelta(hours=2)
    tavus.listed = [
        {"provider_session_id": "t-old-1", "session_id": "ps_" + "1" * 26, "created_at": old},
        {"provider_session_id": "t-old-2", "session_id": "ps_" + "2" * 26, "created_at": old},
    ]
    tavus.stop_errors["t-old-1"] = httpx.ReadTimeout("slow")
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        await server.sweep()
    assert tavus.stopped == ["t-old-2"]  # one failed stop does not abort the rest
    assert {"sweeper.list.failed", "sweeper.orphan_stop_failed"} <= set(events(caplog))


@pytest.mark.asyncio
async def test_heartbeat_sweep_isolates_a_failing_session() -> None:
    clock = Clock()
    app, server, _, tavus = build(clock, order=["tavus"])
    async with http(app) as c:
        first, _ = await create(c)
        _second, _ = await create(c)
        original = server._sweep_session

        async def flaky(sid: str) -> None:
            if sid == first:
                raise RuntimeError("store glitch")
            await original(sid)

        server._sweep_session = flaky  # type: ignore[method-assign]
        clock.now += timedelta(seconds=31)
        await server.sweep()
        assert tavus.stopped == ["c2"]


def _cli_accounts(*, anam_fails: bool) -> tuple[respx.Route, respx.Route]:
    respx.get("https://api.anam.ai/v1/sessions/concurrency").mock(
        return_value=httpx.Response(500 if anam_fails else 200, json={"active": 1})
    )
    respx.get("https://api.anam.ai/v1/sessions").mock(
        return_value=httpx.Response(500)
        if anam_fails
        else httpx.Response(200, json={"data": [], "meta": {"next": None}})
    )
    sid = "ps_" + "1" * 26
    respx.get("https://tavusapi.com/v2/conversations").mock(
        return_value=httpx.Response(
            200,
            json={
                "data": [
                    {
                        "conversation_id": "c1",
                        "conversation_name": sid,
                        "conversational_context": f"[[psdk:{sid}]]",
                        "status": "active",
                    },
                    {
                        "conversation_id": "c2",
                        "conversation_name": "ps_" + "2" * 26,
                        "conversational_context": "[[psdk:ps_" + "2" * 26 + "]]",
                        "status": "active",
                    },
                ],
                "total_count": 2,
            },
        )
    )
    end_1 = respx.post("https://tavusapi.com/v2/conversations/c1/end").mock(
        side_effect=httpx.ReadTimeout("slow")
    )
    end_2 = respx.post("https://tavusapi.com/v2/conversations/c2/end").mock(
        return_value=httpx.Response(200)
    )
    return end_1, end_2


@pytest.mark.asyncio
async def test_kill_all_continues_after_anam_outage_and_failed_stop(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    with respx.mock:
        end_1, end_2 = _cli_accounts(anam_fails=True)
        code = await cli.kill_all(True)
    out = capsys.readouterr().out
    assert code == 2
    assert end_1.call_count == 1 and end_2.call_count == 1
    assert "INCOMPLETE - anam listing" in out and "failed: 1" in out


@pytest.mark.asyncio
async def test_kill_all_listing_only_reports_incomplete_with_exit_2(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    with respx.mock:
        end_1, end_2 = _cli_accounts(anam_fails=True)
        code = await cli.kill_all(False, isatty=lambda: False)
    assert code == 2 and end_1.call_count == 0 and end_2.call_count == 0


@pytest.mark.asyncio
async def test_status_reports_incomplete_with_exit_2(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    with respx.mock:
        _cli_accounts(anam_fails=True)
        code = await cli.status()
    out = capsys.readouterr().out
    assert code == 2 and "Tavus active: 2" in out and "INCOMPLETE" in out


def test_status_command_exits_non_zero_when_incomplete(monkeypatch: pytest.MonkeyPatch) -> None:
    async def incomplete() -> int:
        return 2

    monkeypatch.setattr(cli, "status", incomplete)
    with pytest.raises(SystemExit) as exited:
        cli.main(["status"])
    assert exited.value.code == 2


# --- M3: configuration ---------------------------------------------------------------------


def test_yaml_perception_off_unquoted_is_accepted(tmp_path: Path) -> None:
    raw = (FIXTURES / "coach.yaml").read_text(encoding="utf-8")
    raw = raw.replace("model: sonic-3}", "model: sonic-3}\n    perception: off")
    (tmp_path / "coach.yaml").write_text(raw, encoding="utf-8")
    assert yaml.safe_load(raw)["providers"]["tavus"]["perception"] is False
    persona = load_personas(tmp_path)[0]
    assert persona.providers.tavus and persona.providers.tavus.perception == "off"


@pytest.mark.parametrize(
    ("path", "value"),
    [
        (("failover", "start_timeout_ms"), 0),
        (("failover", "media_stall_ms"), -1),
        (("providers", "anam", "voice_detection", "end_of_speech_sensitivity"), 1.5),
        (("providers", "anam", "voice_detection", "silence_before_auto_end_turn_seconds"), 0),
        (("max_session_seconds",), 5),
    ],
)
def test_out_of_range_settings_are_rejected(path: tuple[str, ...], value: float) -> None:
    data = _persona().model_dump()
    target = data
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    with pytest.raises(ValidationError, match=path[-1]):
        Persona.model_validate(data)


@pytest.mark.parametrize(
    ("option", "value"),
    [("heartbeat_timeout_seconds", 0), ("max_concurrent_sessions", 0)],
)
def test_nonpositive_server_limits_are_rejected(option: str, value: float) -> None:
    with pytest.raises(ValueError, match=option):
        build(**{option: value})


def test_real_tavus_without_pal_id_fails_fast() -> None:
    persona = _persona()
    assert persona.providers.tavus is not None
    persona.providers.tavus.pal_id = None
    with pytest.raises(ValueError, match="pal_id missing; run ixylor-persona setup"):
        PersonaServer(
            personas=[persona],
            brain=_ok_brain,
            public_base_url="https://host",
            brain_secret="s",
            anam_api_key="k",
            anam_llm_id="llm",
            tavus_api_key="k",
            tavus_callback_secret="cb",
        )


# --- M4: lock lifetime ---------------------------------------------------------------------


@pytest.mark.asyncio
async def test_session_locks_are_released_after_use() -> None:
    app, server, _, _ = build(order=["tavus"])
    async with http(app) as c:
        sid, token = await create(c)
        await c.post(f"/persona/sessions/{sid}/heartbeat", headers=bearer(token))
        await c.post(f"/persona/sessions/{sid}/end", headers=bearer(token))
        for index in range(20):
            await c.post(f"/persona/sessions/ps_{index:026x}/end", headers=bearer(token))
    await server.sweep()
    assert len(server._locks) == 0


@pytest.mark.asyncio
async def test_brain_close_failure_still_persists_the_answer(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class Iterator:
        def __init__(self) -> None:
            self.sent = False

        def __aiter__(self) -> Iterator:
            return self

        async def __anext__(self) -> str:
            if self.sent:
                raise StopAsyncIteration
            self.sent = True
            return "x"

        async def aclose(self) -> None:
            raise RuntimeError("close broke")

    def brain(ctx: BrainContext) -> AsyncIterator[str]:
        return Iterator()

    sid = "ps_" + "a" * 26
    store = await _store(sid)
    with caplog.at_level(logging.WARNING, logger="ixylor_persona"):
        response = await handle_brain(_request(json.dumps(brain_body(sid)).encode()), store, brain)
        assert isinstance(response, StreamingResponse)
        await _drain(response)
    session = await store.get(sid)
    assert session and session.history[-1].text == "x"
    assert "brain.close.failed" in events(caplog)


@pytest.mark.asyncio
async def test_store_failure_while_finalizing_still_ends_the_stream(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class BrokenAppend(InMemoryStore):
        appended = 0

        async def append_turn(self, session_id: str, turn: TranscriptTurn) -> None:
            self.appended += 1
            if turn.role == "assistant":
                raise RuntimeError("storage down")
            await super().append_turn(session_id, turn)

    sid = "ps_" + "a" * 26
    store = BrokenAppend()
    await store.create(Session(sid, _persona(), "anam"))
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        response = await handle_brain(
            _request(json.dumps(brain_body(sid)).encode()), store, _ok_brain
        )
        assert isinstance(response, StreamingResponse)
        chunks = await asyncio.wait_for(_drain(response), 2)
    assert chunks[-1] == "data: [DONE]\n\n"
    assert "brain.finalize.failed" in events(caplog)


@pytest.mark.asyncio
async def test_failing_error_event_hook_is_logged(caplog: pytest.LogCaptureFixture) -> None:
    async def failing(ctx: BrainContext) -> AsyncIterator[str]:
        raise RuntimeError("brain broke")
        yield ""  # pragma: no cover

    async def on_event(s: str, kind: str) -> None:
        raise RuntimeError("hook broke")

    sid = "ps_" + "a" * 26
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        response = await handle_brain(
            _request(json.dumps(brain_body(sid)).encode()),
            await _store(sid),
            failing,
            on_event=on_event,
        )
        assert isinstance(response, StreamingResponse)
        chunks = await _drain(response)
        await asyncio.sleep(0.01)  # callbacks run in the background
    assert chunks[-1] == "data: [DONE]\n\n"
    assert {"brain.error", "brain.hook.failed"} <= set(events(caplog))
