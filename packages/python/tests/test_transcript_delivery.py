"""Every turn of a conversation reaches the store and ``on_transcript`` once and in order."""

import asyncio
import json
import logging
from collections.abc import AsyncIterator

import httpx
import pytest
from starlette.responses import StreamingResponse
from test_brain_failures import request_for
from test_server import brain_body, client, create, fixture

from ixylor_persona import BrainContext, InMemoryStore, TranscriptTurn
from ixylor_persona._hooks import _HookDispatcher
from ixylor_persona.brain import BrainRuns, handle_brain

BRAIN = "/persona/brain/chat/completions"
AUTH = {"Authorization": "Bearer secret"}


async def _echo(ctx: BrainContext) -> AsyncIterator[str]:
    yield "Re: " + ctx.messages[-1]["content"]


def _wire(monkeypatch, brain, hook):
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", brain)
    monkeypatch.setattr(server, "_on_transcript", hook)
    return app, server


async def _say(http: httpx.AsyncClient, sid: str, text: str) -> httpx.Response:
    return await http.post(BRAIN, json=brain_body(sid, text), headers=AUTH)


async def test_a_slow_hook_still_receives_turns_in_order(monkeypatch) -> None:
    heard: list[str] = []

    async def hook(_sid: str, turn: TranscriptTurn) -> None:
        await asyncio.sleep(0.05 if turn.text == "one" else 0)
        heard.append(turn.text)

    app, server = _wire(monkeypatch, _echo, hook)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        for text in ("one", "two"):
            await _say(http, sid, text)
        await server._hooks.idle()
    assert heard == ["one", "Re: one", "two", "Re: two"]


async def test_ended_is_reported_after_the_last_turn(monkeypatch) -> None:
    heard: list[str] = []

    async def hook(_sid: str, turn: TranscriptTurn) -> None:
        await asyncio.sleep(0.02)
        heard.append(turn.text)

    async def event(_sid: str | None, name: str) -> None:
        heard.append(name)

    app, server = _wire(monkeypatch, _echo, hook)
    monkeypatch.setattr(server, "_on_event", event)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await _say(http, sid, "bye")
        await http.post(f"/persona/sessions/{sid}/end")
        await server._hooks.idle()
    assert heard == ["started", "bye", "Re: bye", "ended"]


async def test_a_hook_stuck_on_the_user_turn_does_not_swallow_the_answer(monkeypatch) -> None:
    heard: list[str] = []

    async def hook(_sid: str, turn: TranscriptTurn) -> None:
        if turn.role == "user":
            await asyncio.Event().wait()
        heard.append(turn.text)

    app, server = _wire(monkeypatch, _echo, hook)
    server._hooks.timeout = 0.05
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await _say(http, sid, "hello")
        await server._hooks.idle()
    assert heard == ["Re: hello"]


async def test_one_slow_session_does_not_delay_another() -> None:
    hooks = _HookDispatcher(timeout=60)
    release, done = asyncio.Event(), asyncio.Event()

    async def finish() -> None:
        done.set()

    hooks.dispatch("on_transcript", release.wait, session_id="slow")  # type: ignore[arg-type]
    hooks.dispatch("on_transcript", finish, session_id="quick")
    await asyncio.wait_for(done.wait(), 1)
    release.set()
    await hooks.idle()
    assert not hooks._last


@pytest.mark.parametrize("ending", ["disconnected", "expired"])
async def test_user_turn_is_sent_when_its_answer_is_never_requested(ending: str) -> None:
    heard: list[str] = []

    async def hook(_sid: str, turn: TranscriptTurn) -> None:
        heard.append(turn.text)

    app, server, *_ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        hooks, runs = _HookDispatcher(), BrainRuns()
        response = await handle_brain(
            request_for(json.dumps(brain_body(sid, "still there?")).encode()),
            server.store,
            _echo,
            on_transcript=hook,
            runs=runs,
            hooks=hooks,
        )
        assert isinstance(response, StreamingResponse)
        if ending == "disconnected":
            stream = response.body_iterator
            await anext(stream)  # type: ignore[arg-type]
            await stream.aclose()  # type: ignore[attr-defined]
        await hooks.idle()
    assert heard == ["still there?"]


async def test_user_turn_is_sent_when_the_store_fails_right_after_saving_it(monkeypatch) -> None:
    heard: list[str] = []

    async def hook(_sid: str, turn: TranscriptTurn) -> None:
        heard.append(turn.text)

    class FlakyStore(InMemoryStore):
        fail = False

        async def append_turn(self, session_id: str, turn: TranscriptTurn) -> None:
            await super().append_turn(session_id, turn)
            self.fail = turn.role == "user"

        async def get(self, session_id: str):
            if self.fail:
                self.fail = False
                raise ConnectionError("store unavailable")
            return await super().get(session_id)

    app, server = _wire(monkeypatch, _echo, hook)
    monkeypatch.setattr(server, "store", FlakyStore())
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        with pytest.raises(ConnectionError):
            await _say(http, sid, "hello")
        await _say(http, sid, "hello")  # the provider retries
        await server._hooks.idle()
        session = await server.store.get(sid)
        assert session
        assert [t.text for t in session.history] == ["hello", "Re: hello"]
    assert heard == ["hello", "Re: hello"]


async def test_words_already_spoken_are_kept_when_the_brain_ignores_the_cut_off(
    monkeypatch,
) -> None:
    speaking, release = asyncio.Event(), asyncio.Event()

    async def stubborn(ctx: BrainContext) -> AsyncIterator[str]:
        if ctx.messages[-1]["content"] == "old":
            yield "Already said"
            speaking.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                await release.wait()
            yield " too late"
        else:
            yield "New answer"

    async def hook(_sid: str, _turn: TranscriptTurn) -> None:
        return None

    app, server = _wire(monkeypatch, stubborn, hook)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        old = asyncio.create_task(_say(http, sid, "old"))
        await speaking.wait()
        await _say(http, sid, "new")
        release.set()
        await old
        session = await server.store.get(sid)
        assert session
        assert [(t.text, t.interrupted) for t in session.history] == [
            ("old", False),
            ("Already said", True),
            ("new", False),
            ("New answer", False),
        ]


async def test_shutdown_reports_callbacks_it_had_to_abandon(caplog) -> None:
    hooks = _HookDispatcher(timeout=60)

    async def stuck() -> None:
        await asyncio.Event().wait()

    for _ in range(2):
        hooks.dispatch("on_transcript", stuck, session_id="ps_1")
    with caplog.at_level(logging.WARNING, logger="ixylor_persona.hooks"):
        await hooks.close(0.01)
    record = next(r for r in caplog.records if r.message == "hook.abandoned")
    assert record.__dict__["count"] == 2
