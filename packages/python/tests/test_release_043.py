"""Findings of the independent 0.4.3 review: capacity, slow failover, push to talk, shutdown."""

import asyncio
import json
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import FastAPI
from starlette.responses import StreamingResponse
from test_brain_failures import request_for
from test_server import brain_body, client, create, fixture

from ixylor_persona import AnamSettings, BrainContext, PersonaServer, build_persona
from ixylor_persona.brain import BrainRuns, handle_brain, ptt_text_hash
from ixylor_persona.testing import FakeProviderAdapter


class _Clock:
    def __init__(self) -> None:
        self.now = datetime(2026, 1, 1, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


async def _create_open(http, server: PersonaServer) -> dict:
    """Start a call whose Anam conversation the browser has opened and registered."""
    grant = await create(http)
    session = await server.store.get(str(grant["session_id"]))
    assert session
    session.attempts[-1].provider_session_id = "anam-conversation"
    return grant


async def _hello(_ctx: BrainContext) -> AsyncIterator[str]:
    yield "Hello"


def _anam_server(adapter: FakeProviderAdapter, clock: _Clock, **options) -> PersonaServer:
    return PersonaServer(
        brain=_hello,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={"anam": adapter},
        clock=clock,
        **options,
    )


def _persona(seconds: int = 900):
    return build_persona(
        prompt="p",
        providers=["anam"],
        anam=AnamSettings(avatar_id="a", voice_id="v"),
        max_session_seconds=seconds,
    )


async def test_a_call_the_browser_never_opened_frees_its_place_once_its_token_expired() -> None:
    clock = _Clock()
    server = _anam_server(
        FakeProviderAdapter("anam", token_only=True), clock, max_sessions_per_user=1
    )
    async with server.lifespan(FastAPI()):
        grant = await server.create_session(_persona(), user_id="u1")
        assert await server.end_session(grant.session_id) == "pending"

        clock.now += timedelta(seconds=100)  # the token still works: keep the place
        await server._discover_unbound()
        await server.sweep()
        assert await server.list_sessions()

        clock.now += timedelta(seconds=90)
        await server._discover_unbound()
        await server.sweep()
        assert not await server.list_sessions()
        await server.create_session(_persona(), user_id="u1")


@pytest.mark.parametrize("listing", ["fails", "shows the call"])
async def test_the_place_is_kept_while_the_call_could_still_be_running(
    listing: str, monkeypatch
) -> None:
    clock = _Clock()
    adapter = FakeProviderAdapter("anam", token_only=True)
    server = _anam_server(adapter, clock)
    async with server.lifespan(FastAPI()):
        grant = await server.create_session(_persona())
        if listing == "fails":

            async def unavailable() -> list[dict[str, object]]:
                raise ConnectionError("provider down")

            monkeypatch.setattr(adapter, "list_active", unavailable)
        else:
            adapter.open_anam_session(grant.credentials.session_token)  # type: ignore[union-attr]

            async def refuse(_identifier: str) -> None:
                raise ConnectionError("stop failed")

            monkeypatch.setattr(adapter, "stop", refuse)
            server._stop_retry_delays = ()
        await server.end_session(grant.session_id)
        clock.now += timedelta(seconds=300)
        await server._discover_unbound()
        await server.sweep()
        assert [s.stop_pending for s in await server.list_sessions()] == [True]


async def test_a_slow_switch_does_not_count_as_a_lost_browser(monkeypatch) -> None:
    app, server, anam, *_ = fixture()
    clock = _Clock()
    monkeypatch.setattr(server, "_clock", clock)

    async def slow_stop(_identifier: str) -> None:
        clock.now += timedelta(seconds=25)

    monkeypatch.setattr(anam, "stop", slow_stop)
    async with client(app) as http:
        grant = await _create_open(http, server)
        clock.now += timedelta(seconds=9)  # last heartbeat was 9 s ago
        switched = await http.post(
            f"/persona/sessions/{grant['session_id']}/failover",
            headers={"Authorization": f"Bearer {grant['client_token']}"},
            json={"from_provider": "anam", "reason": "stall", "expected_attempt": 1},
        )
        assert switched.status_code == 200
        await server.sweep()
        session = await server.store.get(str(grant["session_id"]))
        assert session and session.status == "active"


async def test_failover_does_not_wait_long_for_an_unreachable_old_provider(monkeypatch) -> None:
    app, server, anam, *_ = fixture()

    async def hang(_identifier: str) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(anam, "stop", hang)
    monkeypatch.setattr("ixylor_persona.server._FAILOVER_STOP_SECONDS", 0.05, raising=False)
    async with client(app) as http:
        grant = await _create_open(http, server)
        switched = await asyncio.wait_for(
            http.post(
                f"/persona/sessions/{grant['session_id']}/failover",
                headers={"Authorization": f"Bearer {grant['client_token']}"},
                json={"from_provider": "anam", "reason": "stall"},
            ),
            3,
        )
        assert switched.status_code == 200
        [running] = await server.list_sessions()
        assert running.stop_pending  # the sweeper keeps trying
        monkeypatch.undo()


@pytest.mark.parametrize("newer_turn", [False, True])
async def test_a_dropped_push_to_talk_request_may_be_repeated_once(newer_turn: bool) -> None:
    runs = BrainRuns()
    app, server, *_ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        session = await server.store.get(sid)
        assert session
        session.input_mode = "push_to_talk"
        store = server.store
        commits = ["first"]

        async def consume(_sid: str, digest: str) -> str | None:
            return next((commits.pop() for c in list(commits) if ptt_text_hash(c) == digest), None)

        async def brain(ctx: BrainContext) -> AsyncIterator[str]:
            yield "Answer to " + ctx.messages[-1]["content"]

        async def ask(text: str) -> StreamingResponse:
            response = await handle_brain(
                request_for(json.dumps(brain_body(sid, text)).encode()),
                store,
                brain,
                runs=runs,
                consume_commit=consume,
            )
            return response  # type: ignore[return-value]

        async def read(response) -> str:
            if not isinstance(response, StreamingResponse):
                return ""
            return "".join([str(chunk) async for chunk in response.body_iterator])

        dropped = (await ask("first")).body_iterator
        await anext(dropped)  # type: ignore[arg-type]
        await anext(dropped)  # type: ignore[arg-type]
        await dropped.aclose()  # type: ignore[attr-defined]
        if newer_turn:
            commits.append("second")
            assert "Answer to second" in await read(await ask("second"))
        again = await read(await ask("first"))
        assert ("Answer to first" in again) is not newer_turn
        assert "Answer to first" not in await read(await ask("first"))  # only once
        users = [t.text for t in session.history if t.role == "user"]
        assert users == (["first", "second"] if newer_turn else ["first"])


async def test_shutdown_cancels_slow_brains_together() -> None:
    app, server, *_ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        session = await server.store.get(sid)
        assert session
        runs = BrainRuns()
        started = 0

        async def slow_to_stop(_ctx: BrainContext) -> AsyncIterator[str]:
            nonlocal started
            started += 1
            try:
                yield "x"
                await asyncio.Event().wait()
            finally:
                await asyncio.sleep(0.3)

        sessions = [session]
        for _ in range(2):
            other = await server.store.get(str((await create(http))["session_id"]))
            assert other
            sessions.append(other)
        loop = asyncio.get_running_loop()
        generations = []
        for other in sessions:
            response = await handle_brain(
                request_for(json.dumps(brain_body(other.id)).encode()),
                server.store,
                slow_to_stop,
                runs=runs,
            )
            stream = response.body_iterator  # type: ignore[union-attr]
            await anext(stream)
            await anext(stream)
            generations.append(stream)
        begun = loop.time()
        await runs.cancel_all()
        assert started == 3
        assert loop.time() - begun < 0.6


async def test_the_provider_is_stopped_even_when_the_end_cannot_be_saved(monkeypatch) -> None:
    app, server, anam, *_ = fixture()
    async with client(app) as http:
        grant = await _create_open(http, server)
        sid = str(grant["session_id"])
        update = server.store.update

        async def read_only(_session) -> None:
            raise ConnectionError("store unavailable")

        monkeypatch.setattr(server.store, "update", read_only)
        with pytest.raises(ConnectionError):
            await server.end_session(sid)
        assert list(anam.stopped) == ["anam-conversation"]
        monkeypatch.setattr(server.store, "update", update)
        assert await server.end_session(sid) == "confirmed"
