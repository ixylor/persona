"""Regression tests for independent review 2, server side (N1–N3, N4, N8, N18, N20).

Each test asserts the provider-side effect (which ids were stopped, which starts were never
made) or the brain-side effect (how often the application brain ran), not only SDK records.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal, cast

import httpx
import pytest
from _live_keys import live_marker
from fastapi import FastAPI

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona.brain import Brain, ptt_text_hash
from ixylor_persona.config import Persona, ProviderName, load_personas
from ixylor_persona.marker import canonical_turn_text, find_marker_parts, placeholder
from ixylor_persona.models import Session, TranscriptTurn
from ixylor_persona.providers.base import AmbiguousStartError

FIXTURES = Path(__file__).parent / "personas"
CONTRACTS = Path(__file__).parents[3] / "contracts"
ID_A = "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19"
ID_B = "9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4"


class Clock:
    """Mutable wall clock."""

    def __init__(self) -> None:
        self.now = datetime(2026, 12, 19, 12, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


class Provider:
    """Provider boundary: records starts and stops; ownership and listings are scripted."""

    def __init__(self, name: ProviderName) -> None:
        self.name: ProviderName = name
        self.stopped: list[str] = []
        self.keys: list[str | None] = []
        """Attempt key of each start, in order (what the provider marker carries)."""
        self.owner: dict[str, tuple[str, str | None]] = {}
        """provider id -> (session id, attempt key) as the provider would report it."""
        self.listed: list[dict[str, object]] = []
        self.start_gate: asyncio.Event | None = None
        self.start_entered = asyncio.Event()
        self.start_errors: list[Exception] = []
        self.counter = 0

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        self.start_entered.set()
        if self.start_gate is not None:
            await self.start_gate.wait()
        if self.start_errors:
            raise self.start_errors.pop(0)
        self.keys.append(session.attempt_key())
        self.counter += 1
        if self.name == "anam":
            return {"type": "anam", "session_token": f"tok{self.counter}"}
        identifier = f"c{self.counter}"
        self.owner[identifier] = (session.id, session.attempt_key())
        return {
            "type": "tavus",
            "conversation_id": identifier,
            "room_url": f"https://daily/{identifier}",
            "meeting_token": "mt",
        }

    async def stop(self, provider_session_id: str) -> None:
        self.stopped.append(provider_session_id)

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        return self.owner.get(provider_session_id, ("", None))[0] == session_id

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        sid, key = self.owner.get(provider_session_id, ("", None))
        return key if sid == session_id else None

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None:
        return None

    async def list_active(self) -> list[dict[str, object]]:
        return list(self.listed)

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]:
        return "failover"


class Recorder:
    """Application brain that counts invocations; an optional gate holds every answer."""

    def __init__(self) -> None:
        self.calls = 0
        self.gate: asyncio.Event | None = None

    async def brain(self, ctx: BrainContext) -> AsyncIterator[str]:
        self.calls += 1
        if self.gate is not None:
            await self.gate.wait()
        yield "ok"


def build(
    *,
    order: list[ProviderName] | None = None,
    mode: Literal["hands_free", "push_to_talk"] = "hands_free",
    clock: Clock | None = None,
    brain: Brain | None = None,
    **kwargs: object,
) -> tuple[FastAPI, PersonaServer, Provider, Provider, Recorder]:
    personas = load_personas(FIXTURES)
    if order is not None:
        personas[0].failover.order = order
    personas[0].input.mode = mode
    anam, tavus, recorder = Provider("anam"), Provider("tavus"), Recorder()
    options: dict[str, object] = {
        "personas": personas,
        "brain": brain or recorder.brain,
        "public_base_url": "https://host",
        "brain_secret": "brain-secret",
        "tavus_callback_secret": "callback-secret",
        "adapters": {"anam": anam, "tavus": tavus},
        "clock": clock or Clock(),
    }
    options.update(kwargs)
    server = PersonaServer(**options)  # type: ignore[arg-type]
    server._stop_retry_delays = (0.0,)
    app = FastAPI()
    app.include_router(server.router, prefix="/persona")
    return app, server, anam, tavus, recorder


def http(app: FastAPI) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


async def create(c: httpx.AsyncClient, **body: object) -> dict[str, object]:
    response = await c.post("/persona/sessions", json={"persona": "coach", **body})
    assert response.status_code == 200, response.text
    grant: dict[str, object] = response.json()
    c.headers["Authorization"] = f"Bearer {grant['client_token']}"
    return grant


async def switch(c: httpx.AsyncClient, sid: str, src: str, target: str) -> httpx.Response:
    return await c.post(
        f"/persona/sessions/{sid}/failover",
        json={"from_provider": src, "reason": "manual", "target": target},
    )


async def register(c: httpx.AsyncClient, sid: str, provider_id: str) -> httpx.Response:
    return await c.post(
        f"/persona/sessions/{sid}/provider-session",
        json={"provider": "anam", "provider_session_id": provider_id},
    )


async def stored(server: PersonaServer, sid: str) -> Session:
    session = await server.store.get(sid)
    assert session is not None
    return session


def brain_body(sid: str, user: str) -> dict[str, object]:
    return {
        "model": "m",
        "stream": True,
        "messages": [
            {"role": "system", "content": "placeholder " + live_marker(sid)},
            {"role": "user", "content": user},
        ],
    }


BRAIN = "/persona/brain/chat/completions"
BRAIN_AUTH = {"Authorization": "Bearer brain-secret"}


# --- N2: registration binds by the attempt key the provider reports ----------------------


@pytest.mark.asyncio
async def test_markers_name_each_attempt_with_a_distinct_key() -> None:
    app, server, anam, _, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        assert (await switch(c, sid, "anam", "tavus")).status_code == 200
        assert (await switch(c, sid, "tavus", "anam")).status_code == 200
    session = await stored(server, sid)
    keys = [a.key for a in session.attempts]
    assert len(set(keys)) == 3
    assert anam.keys == [keys[0], keys[2]]
    assert find_marker_parts(placeholder(sid, keys[0])) == (sid, keys[0])


@pytest.mark.asyncio
async def test_late_registration_of_an_old_attempt_never_takes_the_newer_slot() -> None:
    # Anam A -> Tavus -> Anam B; A's id arrives late, after B's.
    app, server, anam, tavus, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await switch(c, sid, "anam", "tavus")
        await switch(c, sid, "tavus", "anam")
        key_a, key_b = anam.keys
        anam.owner[ID_A] = (sid, key_a)
        anam.owner[ID_B] = (sid, key_b)
        assert (await register(c, sid, ID_B)).status_code == 200
        assert (await register(c, sid, ID_A)).status_code == 200
    session = await stored(server, sid)
    a, _, b = session.attempts
    assert (a.provider_session_id, b.provider_session_id) == (ID_A, ID_B)
    assert anam.stopped == [ID_A]  # the live attempt B keeps running
    assert b.stop_state == "none" and a.stop_state == "confirmed"
    assert tavus.stopped == ["c1"]


@pytest.mark.asyncio
async def test_registration_of_an_owned_id_with_an_unknown_key_stops_it() -> None:
    app, server, anam, _, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        anam.owner[ID_A] = (sid, "0" * 12)  # ours by both marks, but no such attempt
        response = await register(c, sid, ID_A)
    assert response.status_code == 200
    assert anam.stopped == [ID_A]
    assert (await stored(server, sid)).attempts[0].provider_session_id is None


@pytest.mark.asyncio
async def test_registration_without_an_attempt_key_is_rejected() -> None:
    app, _, anam, _, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        anam.owner[ID_A] = (sid, None)
        response = await register(c, sid, ID_A)
    assert response.status_code == 403
    assert anam.stopped == []


@pytest.mark.asyncio
async def test_a_second_id_for_an_already_bound_attempt_conflicts() -> None:
    app, server, anam, _, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await switch(c, sid, "anam", "tavus")
        await switch(c, sid, "tavus", "anam")
        key_a = anam.keys[0]
        anam.owner[ID_A] = (sid, key_a)
        anam.owner[ID_B] = (sid, key_a)
        assert (await register(c, sid, ID_A)).status_code == 200
        response = await register(c, sid, ID_B)
    assert response.status_code == 409
    assert (await stored(server, sid)).attempts[0].provider_session_id == ID_A


# --- N1: budget counts outstanding attempts; listings reconcile per attempt -------------


@pytest.mark.asyncio
async def test_switches_cannot_pile_up_unstopped_attempts_beyond_the_budget() -> None:
    app, server, _anam, tavus, _ = build(max_concurrent_sessions=1)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        # The Anam attempt never registered its id, so its stop cannot be confirmed yet.
        response = await switch(c, sid, "anam", "tavus")
    assert response.status_code == 429
    assert response.json()["detail"] == {"error": "budget_exceeded"}
    assert tavus.counter == 0  # no second paid session was created
    session = await stored(server, sid)
    assert [a.provider for a in session.attempts] == ["anam"]


@pytest.mark.asyncio
async def test_a_confirmed_stop_frees_budget_for_the_switch() -> None:
    app, _server, anam, tavus, _ = build(max_concurrent_sessions=1)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        anam.owner[ID_A] = (sid, anam.keys[0])
        assert (await register(c, sid, ID_A)).status_code == 200
        response = await switch(c, sid, "anam", "tavus")
    assert response.status_code == 200
    assert anam.stopped == [ID_A] and tavus.counter == 1


@pytest.mark.asyncio
async def test_create_is_refused_while_an_ended_sessions_attempt_is_unconfirmed() -> None:
    app, _, _, _, _ = build(max_concurrent_sessions=1)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        ended = await c.post(f"/persona/sessions/{sid}/end")
        assert ended.json()["stop"] == "pending"
        response = await c.post("/persona/sessions", json={"persona": "coach"})
    assert response.status_code == 429


@pytest.mark.asyncio
async def test_sweeper_finds_and_stops_an_ended_sessions_unregistered_attempt() -> None:
    app, server, anam, _, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await c.post(f"/persona/sessions/{sid}/end")
    anam.listed = [
        {"provider_session_id": ID_A, "session_id": sid, "attempt_key": anam.keys[0]},
    ]
    await server.sweep()
    session = await stored(server, sid)
    assert anam.stopped == [ID_A]
    assert session.attempts[0].provider_session_id == ID_A
    assert session.attempts[0].stop_state == "confirmed" and not session.needs_cleanup


@pytest.mark.asyncio
async def test_sweeper_keeps_the_live_attempt_and_binds_it() -> None:
    app, server, anam, _, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
    anam.listed = [
        {"provider_session_id": ID_A, "session_id": sid, "attempt_key": anam.keys[0]},
    ]
    await server.sweep()
    assert anam.stopped == []
    assert (await stored(server, sid)).attempts[0].provider_session_id == ID_A


@pytest.mark.asyncio
async def test_sweeper_stops_a_sibling_attempt_of_an_active_session() -> None:
    app, server, anam, _, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await switch(c, sid, "anam", "tavus")
        await switch(c, sid, "tavus", "anam")
    key_a, key_b = anam.keys
    anam.listed = [
        {"provider_session_id": ID_A, "session_id": sid, "attempt_key": key_a},
        {"provider_session_id": ID_B, "session_id": sid, "attempt_key": key_b},
        {"provider_session_id": "stray", "session_id": sid, "attempt_key": "f" * 12},
    ]
    await server.sweep()
    # The fake listing never drops stopped ids, so a later pass may stop "stray" again.
    assert set(anam.stopped) == {ID_A, "stray"}
    assert ID_B not in anam.stopped


@pytest.mark.asyncio
async def test_sweeper_leaves_an_unkeyed_session_of_an_active_session_alone() -> None:
    app, server, anam, _, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
    anam.listed = [{"provider_session_id": ID_A, "session_id": sid, "attempt_key": None}]
    await server.sweep()
    assert anam.stopped == []


@pytest.mark.asyncio
async def test_unregistered_attempts_trigger_a_bounded_provider_listing() -> None:
    clock = Clock()
    app, server, anam, _, _ = build(clock=clock)
    calls = 0
    original = anam.list_active

    async def counting() -> list[dict[str, object]]:
        nonlocal calls
        calls += 1
        return await original()

    anam.list_active = counting  # type: ignore[method-assign]
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await c.post(f"/persona/sessions/{sid}/end")
    await server._sweep_heartbeats()
    await server._sweep_heartbeats()  # within 30 s: no second listing
    clock.now += timedelta(seconds=31)
    await server._sweep_heartbeats()
    assert calls == 2


# --- N3: recoverable creation intent ---------------------------------------------------


@pytest.mark.asyncio
async def test_cancelled_create_never_stays_starting_and_holds_no_anam_budget() -> None:
    app, server, anam, _, _ = build(order=["anam"], max_concurrent_sessions=1)
    anam.start_gate = asyncio.Event()
    async with http(app) as c:
        task = asyncio.create_task(c.post("/persona/sessions", json={"persona": "coach"}))
        await anam.start_entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        anam.start_gate.set()
        (session,) = server.store._sessions.values()  # type: ignore[attr-defined]
        assert session.status == "ended"
        # An Anam token that never reached a browser cannot start a session.
        assert session.attempts[0].stop_state == "abandoned" and not session.needs_cleanup
        anam.start_entered.clear()
        assert (await c.post("/persona/sessions", json={"persona": "coach"})).status_code == 200


@pytest.mark.asyncio
async def test_cancelled_tavus_create_stays_tracked_until_found_and_stopped() -> None:
    app, server, _, tavus, _ = build(order=["tavus"])
    tavus.start_gate = asyncio.Event()
    async with http(app) as c:
        task = asyncio.create_task(c.post("/persona/sessions", json={"persona": "coach"}))
        await tavus.start_entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    (session,) = server.store._sessions.values()  # type: ignore[attr-defined]
    assert session.status == "ended" and session.needs_cleanup
    assert session.attempts[0].stop_state == "pending"
    tavus.listed = [
        {
            "provider_session_id": "c9",
            "session_id": session.id,
            "attempt_key": session.attempts[0].key,
        }
    ]
    await server.sweep()
    assert tavus.stopped == ["c9"] and not session.needs_cleanup


@pytest.mark.asyncio
async def test_ambiguous_create_not_yet_listed_keeps_budget_until_reconciled() -> None:
    app, server, _, tavus, _ = build(order=["tavus"], max_concurrent_sessions=1)
    tavus.start_errors = [AmbiguousStartError("timeout")]
    async with http(app) as c:
        failed = await c.post("/persona/sessions", json={"persona": "coach"})
        assert failed.status_code == 502
        (session,) = await server.store.list_active()
        assert session.needs_cleanup and session.attempts[0].stop_state == "pending"
        # Budget stays reserved: the conversation may be running.
        assert (await c.post("/persona/sessions", json={"persona": "coach"})).status_code == 429
        tavus.listed = [
            {
                "provider_session_id": "c-late",
                "session_id": session.id,
                "attempt_key": session.attempts[0].key,
            }
        ]
        await server.sweep()
        assert tavus.stopped == ["c-late"]
        assert (await c.post("/persona/sessions", json={"persona": "coach"})).status_code == 200


@pytest.mark.asyncio
async def test_unfound_pending_attempt_is_abandoned_after_the_provider_caps() -> None:
    clock = Clock()
    app, server, _, tavus, _ = build(order=["tavus"], clock=clock)
    tavus.start_errors = [AmbiguousStartError("timeout")]
    async with http(app) as c:
        assert (await c.post("/persona/sessions", json={"persona": "coach"})).status_code == 502
    (session,) = await server.store.list_active()
    clock.now += timedelta(seconds=120 + session.persona.max_session_seconds + 61)
    await server.sweep()
    assert session.attempts[0].stop_state == "abandoned" and not session.needs_cleanup


@pytest.mark.asyncio
async def test_a_stale_starting_record_is_ended_by_the_sweeper() -> None:
    clock = Clock()
    _, server, _, _, _ = build(clock=clock)
    persona = next(iter(server.personas.values()))
    session = Session("ps_" + "a" * 26, persona, "tavus")
    session.status = "starting"
    session.created_at = clock.now
    await server.store.create(session)
    await server.sweep()
    assert session.status == "starting"
    clock.now += timedelta(seconds=121)
    await server.sweep()
    assert session.status == "ended"


@pytest.mark.asyncio
async def test_definite_start_failure_reserves_nothing() -> None:
    app, server, anam, _tavus, _ = build(max_concurrent_sessions=1)
    anam.start_errors = [RuntimeError("429 from provider")]
    async with http(app) as c:
        grant = await create(c)
    assert grant["provider"] == "tavus"
    session = await stored(server, str(grant["session_id"]))
    assert [a.provider for a in session.attempts] == ["tavus"]


# --- N4: warn when real providers run without application auth -------------------------


def test_real_providers_without_authorize_hook_log_a_warning(
    caplog: pytest.LogCaptureFixture,
) -> None:
    with caplog.at_level(logging.WARNING, logger="ixylor_persona"):
        PersonaServer(
            personas=FIXTURES,
            brain=Recorder().brain,
            public_base_url="https://host",
            brain_secret="brain-secret",
            tavus_api_key="key",
            tavus_callback_secret="cb",
            anam_api_key="key",
            anam_llm_id="llm",
        )
    assert any(getattr(r, "event", "") == "security.authorize_missing" for r in caplog.records)


# --- N5: the requested input mode applies from creation --------------------------------


@pytest.mark.asyncio
async def test_create_with_push_to_talk_gates_the_first_brain_call() -> None:
    app, server, _, _, recorder = build()
    async with http(app) as c:
        grant = await create(c, input_mode="push_to_talk")
        sid = str(grant["session_id"])
        config = grant["client_config"]
        assert isinstance(config, dict) and config["input_mode"] == "push_to_talk"
        response = await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
    assert response.status_code == 200
    assert recorder.calls == 0
    assert (await stored(server, sid)).input_mode == "push_to_talk"


# --- N8: a fresh commit wins over an identical running answer --------------------------


async def ptt_commit(c: httpx.AsyncClient, sid: str, text: str, turn_id: str) -> None:
    response = await c.post(
        f"/persona/sessions/{sid}/turn",
        json={"action": "commit", "turn_id": turn_id, "text_sha256": ptt_text_hash(text)},
    )
    assert response.json() == {"ok": True, "mode": "push_to_talk"}


@pytest.mark.asyncio
async def test_second_committed_yes_is_a_new_turn_and_leaves_no_commit_behind() -> None:
    app, server, _, _, recorder = build(mode="push_to_talk")
    recorder.gate = asyncio.Event()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await ptt_commit(c, sid, "yes", "t1")
        first = asyncio.create_task(c.post(BRAIN, json=brain_body(sid, "yes"), headers=BRAIN_AUTH))
        while recorder.calls < 1:
            await asyncio.sleep(0)
        await ptt_commit(c, sid, "yes", "t2")
        second = asyncio.create_task(c.post(BRAIN, json=brain_body(sid, "yes"), headers=BRAIN_AUTH))
        while recorder.calls < 2:
            await asyncio.sleep(0)
        recorder.gate.set()
        await asyncio.gather(first, second)
        # No commit is left over: a later uncommitted "yes" must not reach the brain.
        late = await c.post(BRAIN, json=brain_body(sid, "yes"), headers=BRAIN_AUTH)
    assert late.status_code == 200
    assert recorder.calls == 2
    session = await stored(server, sid)
    assert session.ptt_commits == []
    # The older answer was cut off before it said anything; only the fresh turn answered.
    answers = [(t.text, t.interrupted) for t in session.history if t.role == "assistant"]
    assert answers == [("ok", False)]
    assert [t.text for t in session.history if t.role == "user"] == ["yes", "yes"]


@pytest.mark.asyncio
async def test_provider_retry_without_a_commit_joins_the_running_committed_turn() -> None:
    app, _, _, _, recorder = build(mode="push_to_talk")
    recorder.gate = asyncio.Event()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await ptt_commit(c, sid, "yes", "t1")
        first = asyncio.create_task(c.post(BRAIN, json=brain_body(sid, "yes"), headers=BRAIN_AUTH))
        while recorder.calls < 1:
            await asyncio.sleep(0)
        retry = asyncio.create_task(c.post(BRAIN, json=brain_body(sid, "yes"), headers=BRAIN_AUTH))
        await asyncio.sleep(0.01)
        recorder.gate.set()
        results = await asyncio.gather(first, retry)
    assert recorder.calls == 1
    assert all('"content": "ok"' in r.text for r in results)


@pytest.mark.asyncio
async def test_cancelled_commit_admits_nothing() -> None:
    app, _, _, _, recorder = build(mode="push_to_talk")
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await ptt_commit(c, sid, "hello", "t1")
        cancel = await c.post(
            f"/persona/sessions/{sid}/turn", json={"action": "cancel", "turn_id": "t1"}
        )
        assert cancel.json() == {"ok": True, "mode": "push_to_talk"}
        await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
    assert recorder.calls == 0


# --- N18: a brain callable that raises before returning its iterator -------------------


@pytest.mark.asyncio
async def test_brain_factory_raising_synchronously_ends_the_stream_cleanly() -> None:
    def broken(ctx: BrainContext) -> AsyncIterator[str]:
        raise RuntimeError("misconfigured brain")

    events: list[str] = []

    async def on_event(sid: str | None, event: str) -> None:
        events.append(event)

    app, server, _, _, _ = build(brain=cast(Brain, broken), on_session_event=on_event)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        response = await asyncio.wait_for(
            c.post(BRAIN, json=brain_body(sid, "hi"), headers=BRAIN_AUTH), 5
        )
    assert response.status_code == 200
    assert response.text.endswith("data: [DONE]\n\n")
    assert '"finish_reason": "stop"' in response.text
    assert "error" in events
    assert server._runs._active == {}


# --- N20: one canonical text for browser and server ------------------------------------


def test_canonical_text_matches_the_shared_fixtures() -> None:
    cases = json.loads((CONTRACTS / "ptt-canonical.json").read_text(encoding="utf-8"))["cases"]
    assert len(cases) >= 10
    for case in cases:
        assert canonical_turn_text(case["text"]) == case["canonical"], case["name"]
        assert ptt_text_hash(case["text"]) == case["sha256"], case["name"]
        expected = hashlib.sha256(case["canonical"].encode("utf-8")).hexdigest()
        assert case["sha256"] == expected


@pytest.mark.asyncio
async def test_angle_bracket_text_is_not_stripped_on_anam() -> None:
    seen: list[list[dict[str, str]]] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        seen.append(ctx.messages)
        yield "ok"

    app, _, _, _, _ = build(order=["anam"], brain=brain)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await c.post(
            BRAIN, json=brain_body(sid, "<user_mood>blue</user_mood> hi"), headers=BRAIN_AUTH
        )
    assert seen[0][-1]["content"] == "<user_mood>blue</user_mood> hi"


# --- coverage of the new reconciliation branches ---------------------------------------


@pytest.mark.asyncio
async def test_budget_refusal_after_an_ambiguous_first_provider_ends_the_session() -> None:
    app, server, anam, tavus, _ = build(order=["tavus", "anam"], max_concurrent_sessions=1)
    tavus.start_errors = [AmbiguousStartError("timeout")]
    async with http(app) as c:
        response = await c.post("/persona/sessions", json={"persona": "coach"})
    assert response.status_code == 429
    assert anam.counter == 0
    (session,) = await server.store.list_active()
    assert session.status == "ended" and session.needs_cleanup


@pytest.mark.asyncio
async def test_id_registered_after_abandonment_is_still_stopped() -> None:
    clock = Clock()
    app, server, anam, _, _ = build(clock=clock)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await c.post(f"/persona/sessions/{sid}/end")
        clock.now += timedelta(seconds=120 + 900 + 61)
        await server.sweep()
        session = await stored(server, sid)
        assert session.attempts[0].stop_state == "abandoned"
        anam.owner[ID_A] = (sid, anam.keys[0])
        assert (await register(c, sid, ID_A)).status_code == 200
    assert anam.stopped == [ID_A]
    assert session.attempts[0].stop_state == "confirmed"


@pytest.mark.asyncio
async def test_listing_after_abandonment_still_stops_the_session() -> None:
    clock = Clock()
    app, server, anam, _, _ = build(clock=clock)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await c.post(f"/persona/sessions/{sid}/end")
    clock.now += timedelta(seconds=120 + 900 + 61)
    await server.sweep()
    anam.listed = [
        {"provider_session_id": 7, "session_id": sid},  # malformed entries are skipped
        {"provider_session_id": ID_A, "session_id": sid, "attempt_key": anam.keys[0]},
    ]
    await server.sweep()
    assert anam.stopped == [ID_A]


@pytest.mark.asyncio
async def test_one_failing_reconciliation_does_not_stop_the_others(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, anam, _, _ = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
    anam.listed = [{"provider_session_id": ID_A, "session_id": sid, "attempt_key": anam.keys[0]}]

    async def broken(*args: object) -> None:
        raise RuntimeError("store down")

    server._reconcile_listed = broken  # type: ignore[method-assign]
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        await server._sweep_orphans()
    assert any(getattr(r, "event", "") == "sweeper.reconcile_failed" for r in caplog.records)


def test_marker_rejects_a_malformed_attempt_key() -> None:
    with pytest.raises(ValueError, match="attempt_key"):
        placeholder("ps_" + "a" * 26, "XYZ")


@pytest.mark.asyncio
async def test_real_adapters_report_the_attempt_key_only_for_this_session() -> None:
    import respx

    from ixylor_persona.providers.anam import AnamAdapter
    from ixylor_persona.providers.tavus import TavusAdapter

    sid, key = "ps_" + "a" * 26, "b" * 12
    anam_entry = {
        "clientLabel": "ixylor-persona",
        "personaConfig": {"systemPrompt": placeholder(sid, key)},
    }
    tavus_entry = {"conversation_name": sid, "conversational_context": placeholder(sid, key)}
    with respx.mock:
        respx.get("https://api.anam.ai/v1/sessions/a1").mock(
            return_value=httpx.Response(200, json=anam_entry)
        )
        respx.get("https://tavusapi.com/v2/conversations/c1").mock(
            return_value=httpx.Response(200, json=tavus_entry)
        )
        respx.get("https://tavusapi.com/v2/conversations/c404").mock(
            return_value=httpx.Response(404)
        )
        anam = AnamAdapter("key", "llm")
        tavus = TavusAdapter("k", "s", "c", "https://host")
        assert await anam.owned_attempt("a1", sid) == key
        assert await anam.owned_attempt("a1", "ps_" + "f" * 26) is None
        assert await tavus.owned_attempt("c1", sid) == key
        assert await tavus.owned_attempt("c404", sid) is None
        await anam.aclose()
        await tavus.aclose()


# --- N23: setup reports reused resources and can replace them --------------------------


def _setup_args(*, dry_run: bool = False, replace: bool = False) -> object:
    import argparse

    return argparse.Namespace(
        personas=FIXTURES,
        public_base_url="https://host",
        prefix="/persona",
        dry_run=dry_run,
        replace=replace,
    )


@pytest.mark.asyncio
async def test_setup_reports_resources_it_keeps(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    import respx

    from ixylor_persona.cli import setup

    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")
    monkeypatch.setenv("ANAM_LLM_ID", "llm-old")
    with respx.mock:  # any provider request would fail: nothing is registered
        await setup(_setup_args())  # type: ignore[arg-type]
    output = capsys.readouterr().out
    assert "ANAM_LLM_ID=llm-old kept" in output
    assert "PAL_ID=" in output and "kept" in output


@pytest.mark.asyncio
async def test_setup_replace_registers_new_resources(monkeypatch: pytest.MonkeyPatch) -> None:
    import respx

    from ixylor_persona.cli import setup

    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")
    monkeypatch.setenv("ANAM_LLM_ID", "llm-old")
    with respx.mock:
        anam = respx.post("https://api.anam.ai/v1/llms").mock(
            return_value=httpx.Response(200, json={"id": "llm-new"})
        )
        tavus = respx.post("https://tavusapi.com/v2/pals").mock(
            return_value=httpx.Response(200, json={"pal_id": "pal-new"})
        )
        await setup(_setup_args(replace=True))  # type: ignore[arg-type]
    assert anam.call_count == 1 and tavus.call_count >= 1


@pytest.mark.asyncio
async def test_setup_refuses_to_register_without_a_brain_secret(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from ixylor_persona.cli import setup

    monkeypatch.delenv("PERSONA_BRAIN_SECRET", raising=False)
    with pytest.raises(SystemExit, match="PERSONA_BRAIN_SECRET"):
        await setup(_setup_args())  # type: ignore[arg-type]
