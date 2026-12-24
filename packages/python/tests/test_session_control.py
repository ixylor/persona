"""Server-side control of running sessions: ``list_sessions`` and ``end_session``."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from copy import deepcopy
from dataclasses import FrozenInstanceError, asdict
from datetime import timedelta
from typing import Literal

import httpx
import pytest
from fastapi import Request
from fastapi.encoders import jsonable_encoder
from test_review_highs import (
    ANAM_ID,
    BRAIN,
    BRAIN_AUTH,
    Clock,
    bearer,
    brain_body,
    build,
    create,
    http,
)

from ixylor_persona import BrainContext, InMemoryStore, PersonaServer, RunningSession
from ixylor_persona.models import Session, TranscriptTurn

UNKNOWN = "ps_" + "f" * 26
SHUTDOWN = "shutdown"


class DetachedStore(InMemoryStore):
    """Behaves like a database: every read and write is a separate copy."""

    async def create(self, session: Session) -> None:
        await super().create(deepcopy(session))

    async def get(self, session_id: str) -> Session | None:
        return deepcopy(await super().get(session_id))

    async def update(self, session: Session) -> None:
        await super().update(deepcopy(session))

    async def list_active(self) -> list[Session]:
        return deepcopy(await super().list_active())


@pytest.fixture(params=[InMemoryStore, DetachedStore])
def store(request: pytest.FixtureRequest) -> InMemoryStore:
    """Run a test with shared records and with detached copies."""
    created: InMemoryStore = request.param(clock=Clock())
    return created


class Events:
    """Record lifecycle events per session."""

    def __init__(self) -> None:
        self.seen: list[tuple[str | None, str]] = []

    async def __call__(self, sid: str | None, event: str) -> None:
        self.seen.append((sid, event))

    def ended(self, sid: str) -> int:
        return self.seen.count((sid, "ended"))


async def _until(condition: object) -> None:
    """Let other tasks run until ``condition()`` holds."""
    assert callable(condition)
    async with asyncio.timeout(2):
        while not condition():
            await asyncio.sleep(0)


async def _failover(c: httpx.AsyncClient, sid: str, token: str, source: str) -> httpx.Response:
    return await c.post(
        f"/persona/sessions/{sid}/failover",
        json={"from_provider": source, "reason": "stall"},
        headers=bearer(token),
    )


# --- list_sessions ----------------------------------------------------------------------


async def test_list_describes_a_running_session(store: InMemoryStore) -> None:
    async def authorize(request: Request) -> dict[str, object]:
        return {"user_id": "user-1"}

    clock = Clock()
    app, server, _, _ = build(clock, order=["tavus"], store=store, authorize=authorize)
    async with http(app) as c:
        assert await server.list_sessions() == []
        sid, _ = await create(c)
        session = await server.store.get(sid)
        assert session is not None
        assert await server.list_sessions() == [
            RunningSession(
                session_id=sid,
                user_id="user-1",
                persona="coach",
                provider="tavus",
                status="active",
                started_at=clock.now,
                deadline_at=clock.now + timedelta(seconds=session.persona.max_session_seconds),
                stop_pending=False,
            )
        ]
        await server.end_session(sid)
        assert await server.list_sessions() == []


async def test_list_exposes_no_secret_or_private_session_data() -> None:
    async def authorize(request: Request) -> dict[str, object]:
        return {"user_id": "user-1", "claims": "private-claim"}

    app, server, _, _ = build(
        order=["tavus"], authorize=authorize, anam_api_key="anam-key", tavus_api_key="tavus-key"
    )
    async with http(app) as c:
        created = await c.post(
            "/persona/sessions", json={"persona": "coach", "metadata": {"note": "private-note"}}
        )
        sid, token = created.json()["session_id"], created.json()["client_token"]
        await c.post(BRAIN, json=brain_body(sid, "private-question"), headers=BRAIN_AUTH)
        session = await server.store.get(sid)
        listed = await server.list_sessions()
    assert session is not None and session.client_token_hash is not None
    assert set(asdict(listed[0])) == {
        "session_id",
        "user_id",
        "persona",
        "provider",
        "status",
        "started_at",
        "deadline_at",
        "stop_pending",
    }
    text = repr(listed) + json.dumps(jsonable_encoder(listed))
    for private in (
        token,
        session.client_token_hash,
        session.persona.prompt,
        session.attempts[0].key,
        "https://daily",
        "private-",
        "brain-secret",
        "callback-secret",
        "anam-key",
        "tavus-key",
    ):
        assert private not in text


@pytest.mark.parametrize("auth", [None, {}, {"user_id": 7}, {"user_id": {"email": "private"}}])
async def test_list_reports_only_a_string_user_id(auth: dict[str, object] | None) -> None:
    async def authorize(request: Request) -> dict[str, object] | None:
        return auth

    app, server, _, _ = build(order=["tavus"], authorize=authorize if auth is not None else None)
    async with http(app) as c:
        await create(c)
        assert [s.user_id for s in await server.list_sessions()] == [None]


async def test_listed_sessions_are_read_only_snapshots() -> None:
    app, server, _, _ = build(order=["tavus"])
    async with http(app) as c:
        sid, _ = await create(c)
        listed = (await server.list_sessions())[0]
        with pytest.raises(FrozenInstanceError):
            listed.status = "ended"  # type: ignore[misc]
        await server.end_session(sid)
    assert listed.status == "active"


async def test_list_shows_an_unconfirmed_stop_until_it_is_confirmed(store: InMemoryStore) -> None:
    app, server, _, tavus = build(order=["tavus"], store=store)
    tavus.stop_errors["c1"] = RuntimeError("offline")
    async with http(app) as c:
        sid, _ = await create(c)
        assert await server.end_session(sid) == "pending"
        listed = await server.list_sessions()
        assert [(s.session_id, s.status, s.stop_pending) for s in listed] == [(sid, "ended", True)]
        tavus.stop_errors.clear()
        await server.sweep()
        assert await server.list_sessions() == []


async def test_list_shows_a_live_session_whose_old_provider_is_not_stopped() -> None:
    app, server, _, tavus = build(order=["tavus", "anam"])
    tavus.stop_errors["c1"] = RuntimeError("offline")
    async with http(app) as c:
        sid, token = await create(c)
        assert (await _failover(c, sid, token, "tavus")).is_success
        listed = (await server.list_sessions())[0]
        assert (listed.provider, listed.status, listed.stop_pending) == ("anam", "active", True)
        tavus.stop_errors.clear()


# --- end_session: same effect as the browser's end ---------------------------------------


@pytest.mark.parametrize("caller", ["browser", "application"])
async def test_end_has_the_same_effect_for_browser_and_application(
    caller: str, store: InMemoryStore
) -> None:
    entered = asyncio.Event()
    contexts: list[BrainContext] = []

    async def slow(ctx: BrainContext) -> AsyncIterator[str]:
        contexts.append(ctx)
        yield "partial"
        entered.set()
        await asyncio.Event().wait()

    events = Events()
    app, server, _, tavus = build(order=["tavus"], store=store, brain=slow, on_session_event=events)
    async with http(app) as c:
        sid, token = await create(c)
        answer = asyncio.create_task(c.post(BRAIN, json=brain_body(sid), headers=BRAIN_AUTH))
        await asyncio.wait_for(entered.wait(), 2)
        if caller == "browser":
            response = await c.post(f"/persona/sessions/{sid}/end", headers=bearer(token))
            assert response.json() == {"ok": True, "stop": "confirmed"}
        else:
            assert await server.end_session(sid) == "confirmed"
        await asyncio.wait_for(answer, 2)
        beat = await c.post(f"/persona/sessions/{sid}/heartbeat", headers=bearer(token))
        await server._hooks.idle()
        assert events.seen == [(sid, "started"), (sid, "ended")]
    assert beat.status_code == 410
    assert beat.json() == {"detail": {"error": "session_ended"}}
    assert contexts[0].cancelled.is_set() and tavus.stopped == ["c1"]
    session = await server.store.get(sid)
    assert session is not None and session.status == "ended"
    assert session.attempts[0].end_reason == "ended"
    assert [(t.role, t.text, t.interrupted) for t in session.history] == [
        ("user", "Hi", False),
        ("assistant", "partial", True),
    ]


@pytest.mark.parametrize(
    ("reason", "recorded"),
    [("left_the_shop", "left_the_shop"), ("", "ended"), ("x" * 1000, "x" * 200)],
)
async def test_end_records_a_bounded_reason(reason: str, recorded: str) -> None:
    app, server, _, _ = build(order=["tavus"])
    async with http(app) as c:
        sid, _ = await create(c)
        assert await server.end_session(sid, reason=reason) == "confirmed"
        assert await server.end_session(sid, reason="later") == "confirmed"
    session = await server.store.get(sid)
    assert session is not None and session.attempts[0].end_reason == recorded


@pytest.mark.parametrize("sid", [UNKNOWN, "", "not-a-session", UNKNOWN + "\n"])
async def test_end_of_an_unknown_session_returns_none(sid: str) -> None:
    app, server, _, tavus = build(order=["tavus"])
    async with http(app) as c:
        await create(c)
        assert await server.end_session(sid) is None
        assert len(server._locks) == 0 and tavus.stopped == []


async def test_repeated_end_retries_an_unconfirmed_stop_and_notifies_once(
    store: InMemoryStore,
) -> None:
    events = Events()
    app, server, _, tavus = build(order=["tavus"], store=store, on_session_event=events)
    tavus.stop_errors["c1"] = RuntimeError("offline")
    async with http(app) as c:
        sid, _ = await create(c)
        assert await server.end_session(sid) == "pending"
        assert await server.end_session(sid) == "pending"
        tavus.stop_errors.clear()
        assert await server.end_session(sid) == "confirmed"
        assert await server.end_session(sid) == "confirmed"
        await server._hooks.idle()
    assert events.ended(sid) == 1 and tavus.stopped == ["c1"]


async def test_end_stays_pending_until_the_browser_reports_the_anam_session() -> None:
    app, server, anam, _ = build(order=["anam"])
    async with http(app) as c:
        sid, token = await create(c)
        assert await server.end_session(sid) == "pending"
        anam.owned[ANAM_ID] = sid
        bound = await c.post(
            f"/persona/sessions/{sid}/provider-session",
            json={"provider": "anam", "provider_session_id": ANAM_ID},
            headers=bearer(token),
        )
        assert bound.is_success and anam.stopped == [ANAM_ID]
        assert await server.list_sessions() == []


async def test_end_reports_a_store_failure_to_the_application(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app, server, _, _ = build(order=["tavus"])
    async with http(app) as c:
        sid, _ = await create(c)

        async def broken(session_id: str) -> Session | None:
            raise RuntimeError("database down")

        with monkeypatch.context() as patch, pytest.raises(RuntimeError, match="database down"):
            patch.setattr(server.store, "get", broken)
            await server.end_session(sid)
        assert await server.end_session(sid) == "confirmed"


# --- end_session: races ------------------------------------------------------------------


async def _compete(
    kind: str, c: httpx.AsyncClient, server: PersonaServer, sid: str, token: str
) -> None:
    if kind == "browser":
        assert (await c.post(f"/persona/sessions/{sid}/end", headers=bearer(token))).is_success
    elif kind == "failover":
        assert (await _failover(c, sid, token, "tavus")).status_code in (200, 410)
    elif kind == "application":
        assert await server.end_session(sid) == "confirmed"
    elif kind == "watchdog":
        await server._sweep_heartbeats()
    else:
        assert kind == SHUTDOWN
        await server._drain()


@pytest.mark.parametrize("first", ["application", "other"])
@pytest.mark.parametrize("other", ["application", "browser", "failover", "watchdog", SHUTDOWN])
async def test_end_racing_another_transition_stops_everything_and_notifies_once(
    other: str, first: Literal["application", "other"], store: InMemoryStore
) -> None:
    events, clock = Events(), Clock()
    app, server, _, tavus = build(
        clock, order=["tavus", "anam"], store=store, on_session_event=events
    )
    async with http(app) as c:
        sid, token = await create(c)
        if other == "watchdog":
            clock.now += timedelta(seconds=31)  # the heartbeat is lost as well
        tavus.stop_gate = asyncio.Event()

        def end() -> asyncio.Task[object]:
            return asyncio.create_task(server.end_session(sid))  # type: ignore[arg-type]

        def compete() -> asyncio.Task[object]:
            return asyncio.create_task(_compete(other, c, server, sid, token))  # type: ignore[arg-type]

        # The first one holds the session lock inside the provider stop; the second waits.
        starters = (end, compete) if first == "application" else (compete, end)
        tasks = [starters[0]()]
        await _until(server._locks.__len__)
        await asyncio.sleep(0.01)
        tasks.append(starters[1]())
        await asyncio.sleep(0.01)
        assert not any(task.done() for task in tasks)
        tavus.stop_gate.set()
        await asyncio.wait_for(asyncio.gather(*tasks), 5)
        await server._hooks.idle()
        session = await server.store.get(sid)
        assert session is not None and session.status == "ended"
        assert tavus.stopped == ["c1"] and events.ended(sid) == 1
        if other == "failover" and first == "other":
            # The failover won: its new Anam attempt has no provider id yet and is still tracked.
            assert [a.stop_state for a in session.attempts] == ["confirmed", "pending"]
        else:
            assert [a.stop_state for a in session.attempts] == ["confirmed"]
        assert len(server._locks) == 0


async def test_end_during_a_start_waits_and_stops_what_it_created(store: InMemoryStore) -> None:
    app, server, _, tavus = build(order=["tavus"], store=store)
    gate = asyncio.Event()
    start = tavus.start

    async def slow_start(session: Session, persona: object) -> dict[str, str]:
        await gate.wait()
        return await start(session, persona)  # type: ignore[arg-type]

    tavus.start = slow_start  # type: ignore[assignment,method-assign]
    async with http(app) as c:
        creating = asyncio.create_task(create(c))
        await _until(server._locks.__len__)
        await asyncio.sleep(0.01)
        listed = await server.list_sessions()
        assert [(s.status, s.deadline_at is not None) for s in listed] == [("starting", True)]
        ending = asyncio.create_task(server.end_session(listed[0].session_id))
        await asyncio.sleep(0.01)
        assert not ending.done()
        gate.set()
        sid, token = await creating
        assert await ending == "confirmed" and tavus.stopped == ["c1"]
        beat = await c.post(f"/persona/sessions/{sid}/heartbeat", headers=bearer(token))
        assert beat.status_code == 410


async def test_end_keeps_turns_appended_while_the_provider_stops(store: InMemoryStore) -> None:
    app, server, _, tavus = build(order=["tavus"], store=store)
    async with http(app) as c:
        sid, _ = await create(c)
        tavus.stop_gate = asyncio.Event()
        ending = asyncio.create_task(server.end_session(sid))
        await asyncio.sleep(0.01)
        await server.store.append_turn(sid, TranscriptTurn("user", "late", "tavus", "client"))
        tavus.stop_gate.set()
        assert await ending == "confirmed"
    session = await server.store.get(sid)
    assert session is not None and [t.text for t in session.history] == ["late"]


async def test_abandoned_caller_does_not_interrupt_the_end(store: InMemoryStore) -> None:
    events = Events()
    app, server, _, tavus = build(order=["tavus"], store=store, on_session_event=events)
    async with http(app) as c:
        sid, _ = await create(c)
        tavus.stop_gate = asyncio.Event()
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(server.end_session(sid), 0.01)
        tavus.stop_gate.set()
        assert await server.end_session(sid) == "confirmed"
        await server._hooks.idle()
    assert tavus.stopped == ["c1"] and events.ended(sid) == 1


async def test_brain_can_end_its_own_session(store: InMemoryStore) -> None:
    servers: list[PersonaServer] = []

    async def hang_up(ctx: BrainContext) -> AsyncIterator[str]:
        yield "Goodbye"
        await servers[0].end_session(ctx.session_id, reason="hang_up")

    events = Events()
    app, server, _, tavus = build(
        order=["tavus"], store=store, brain=hang_up, on_session_event=events
    )
    servers.append(server)
    async with http(app) as c:
        sid, _ = await create(c)
        await asyncio.wait_for(c.post(BRAIN, json=brain_body(sid), headers=BRAIN_AUTH), 5)
        await _until(lambda: tavus.stopped)
        assert await server.end_session(sid) == "confirmed"
        await server._hooks.idle()
    session = await server.store.get(sid)
    assert session is not None and session.attempts[0].end_reason == "hang_up"
    assert [t.text for t in session.history] == ["Hi", "Goodbye"]
    assert tavus.stopped == ["c1"] and events.ended(sid) == 1


async def test_ending_one_users_sessions_leaves_the_others_running() -> None:
    app, server, _, tavus = build(order=["tavus"])
    async with http(app):
        persona = server.personas["coach"]
        for user in ("alice", "bob", "alice"):
            await server.create_session(persona, user_id=user, check="none")
        tavus.stop_errors["c1"] = RuntimeError("offline")
        results = await asyncio.gather(
            *(
                server.end_session(call.session_id)
                for call in await server.list_sessions()
                if call.user_id == "alice"
            )
        )
        assert results == ["pending", "confirmed"]
        left = await server.list_sessions()
        assert [(s.user_id, s.stop_pending) for s in left] == [("alice", True), ("bob", False)]
        tavus.stop_errors.clear()
