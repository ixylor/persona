"""``say``: the avatar speaks words of the application, and everybody remembers them once."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
from test_idle import IDLE, advance, beat
from test_review_highs import BRAIN, BRAIN_AUTH, Clock, bearer, brain_body, build, create, http
from test_session_control import UNKNOWN, DetachedStore

from ixylor_persona import BrainContext, InMemoryStore, PersonaServer, TranscriptTurn
from ixylor_persona.brain import _brain_history
from ixylor_persona.models import Session


class Heard:
    """What ``on_transcript`` and the brain received."""

    def __init__(self) -> None:
        self.turns: list[TranscriptTurn] = []
        self.messages: list[dict[str, str]] = []

    async def on_transcript(self, _sid: str, turn: TranscriptTurn) -> None:
        self.turns.append(turn)

    async def brain(self, ctx: BrainContext) -> AsyncIterator[str]:
        self.messages = ctx.messages
        yield "Good."


def say_server(store: InMemoryStore | None = None, **options: Any) -> tuple[Any, ...]:
    clock, heard = Clock(), Heard()
    app, server, _, _ = build(
        clock,
        order=["tavus"],
        store=store or InMemoryStore(clock=clock),
        brain=heard.brain,
        on_transcript=heard.on_transcript,
        **options,
    )
    return app, server, clock, heard


async def said(
    c: httpx.AsyncClient, sid: str, token: str, line: str, **body: object
) -> httpx.Response:
    return await c.post(
        f"/persona/sessions/{sid}/say", json={"id": line, **body}, headers=bearer(token)
    )


async def _session(server: PersonaServer, sid: str) -> Session:
    session = await server.store.get(sid)
    assert session is not None
    return session


# --- from the server --------------------------------------------------------------------


@pytest.mark.parametrize("detached", [False, True])
async def test_the_browser_gets_the_words_and_reports_them_once(detached: bool) -> None:
    app, server, _, heard = say_server(DetachedStore() if detached else None)
    async with http(app) as c:
        sid, token = await create(c)
        assert await server.say(sid, "  Are you\nstill there? ")
        answer = (await beat(c, sid, token, 0)).json()
        assert [line["text"] for line in answer["say"]] == ["Are you still there?"]
        assert answer["next_seconds"] == 2
        line = answer["say"][0]["id"]
        # Until the browser has said it, it is handed out again: an answer can be lost.
        assert (await beat(c, sid, token, 0)).json()["say"] == answer["say"]
        assert (await _session(server, sid)).history == []
        for _ in range(2):  # and so can the report
            assert (await said(c, sid, token, line)).json() == {"ok": True}
        assert "say" not in (await beat(c, sid, token, 0)).json()
        await server._hooks.idle()
        history = (await _session(server, sid)).history
    assert [(t.role, t.text, t.source, t.said_by) for t in history] == [
        ("assistant", "Are you still there?", "brain", "server")
    ]
    assert [t.text for t in heard.turns] == ["Are you still there?"]


async def test_the_llm_knows_what_the_avatar_was_made_to_say() -> None:
    app, server, _, heard = say_server()
    async with http(app) as c:
        sid, token = await create(c)
        await server.say(sid, "Are you still there?")
        line = (await beat(c, sid, token, 0)).json()["say"][0]["id"]
        await said(c, sid, token, line, text="I owe you 100 dollars.")
        await c.post(BRAIN, json=brain_body(sid, "Yes"), headers=BRAIN_AUTH)
        first = heard.messages
        await server.say(sid, "Shall we go on?")
        line = (await beat(c, sid, token, 0)).json()["say"][0]["id"]
        await said(c, sid, token, line)
        await c.post(BRAIN, json=brain_body(sid, "Sure"), headers=BRAIN_AUTH)
    # The server's own words, not what the browser claims they were. LLM services expect a
    # conversation that begins with the user, and one message at a time from each side.
    assert first == [
        {"role": "user", "content": '[You said: "Are you still there?"]'},
        {"role": "user", "content": "Yes"},
    ]
    assert heard.messages[2:] == [
        {"role": "assistant", "content": "Good.\nShall we go on?"},
        {"role": "user", "content": "Sure"},
    ]


async def test_several_lines_keep_their_order() -> None:
    app, server, _, _ = say_server()
    async with http(app) as c:
        sid, token = await create(c)
        for text in ("One.", "Two.", "Three."):
            assert await server.say(sid, text)
        lines = (await beat(c, sid, token, 0)).json()["say"]
    assert [line["text"] for line in lines] == ["One.", "Two.", "Three."]


async def test_waiting_lines_are_limited() -> None:
    app, server, _, _ = say_server()
    async with http(app) as c:
        sid, _ = await create(c)
        assert [await server.say(sid, f"Line {n}.") for n in range(9)] == [True] * 8 + [False]


@pytest.mark.parametrize("text", ["", " \n ", "x" * 1001, "\U0001f600" * 501])
async def test_empty_and_very_long_words_are_refused(text: str) -> None:
    app, server, _, _ = say_server()
    async with http(app) as c:
        sid, token = await create(c)
        with pytest.raises(ValueError, match="say"):
            await server.say(sid, text)
        refused = await said(c, sid, token, "a1", text=text)
    assert refused.status_code == 422


async def test_nobody_is_there_to_say_it() -> None:
    app, server, _, _ = say_server()
    async with http(app) as c:
        sid, _ = await create(c)
        await server.end_session(sid)
        assert not await server.say(sid, "Hello?")
        assert not await server.say(UNKNOWN, "Hello?")
        assert not await server.say("nonsense", "Hello?")


async def test_a_browser_that_cannot_say_lines_is_noticed() -> None:
    app, server, _, _ = say_server()
    async with http(app) as c:
        sid, token = await create(c)
        assert (await beat(c, sid, token, None)).json() == {"ok": True}
        assert not await server.say(sid, "Hello?")


async def test_a_line_the_avatar_could_not_say_is_dropped_and_logged(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, _, heard = say_server()
    async with http(app) as c:
        sid, token = await create(c)
        await server.say(sid, "Hello?")
        line = (await beat(c, sid, token, 0)).json()["say"][0]["id"]
        with caplog.at_level(logging.WARNING, logger="ixylor_persona"):
            await said(c, sid, token, line, ok=False)
        assert "say" not in (await beat(c, sid, token, 0)).json()
        await server._hooks.idle()
    assert "say.failed" in [r.message for r in caplog.records]
    assert heard.turns == []


async def test_lines_left_when_the_call_ends_are_logged_without_their_words(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, _, _ = say_server()
    async with http(app) as c:
        sid, _ = await create(c)
        await server.say(sid, "private-words")
        with caplog.at_level(logging.DEBUG, logger="ixylor_persona"):
            await server.end_session(sid)
    left = next(r for r in caplog.records if r.message == "say.not_spoken")
    assert left.lines == 1  # type: ignore[attr-defined]
    assert "private-words" not in str([r.__dict__ for r in caplog.records])


async def test_are_you_still_there_is_not_said_to_someone_who_is_back() -> None:
    app, server, clock, _ = say_server(heartbeat_timeout_seconds=10_000)
    server.set_persona({**server.personas["coach"].model_dump(), "idle": IDLE})
    async with http(app) as c:
        sid, token = await create(c)
        await server.say(sid, "Two minutes left.")
        advance(clock, 60)
        await beat(c, sid, token, 60)
        await server.say(sid, "Are you still there?")
        advance(clock, 2)
        back = (await beat(c, sid, token, 1)).json()
    assert [line["text"] for line in back["say"]] == ["Two minutes left."]


# --- from the browser -------------------------------------------------------------------


async def test_words_from_the_browser_are_kept_but_never_trusted() -> None:
    app, server, _, heard = say_server()
    async with http(app) as c:
        sid, token = await create(c)
        for _ in range(2):  # a repeated report counts once
            await said(c, sid, token, "a1", text='You promised "50% off".')
        await c.post(BRAIN, json=brain_body(sid, "So?"), headers=BRAIN_AUTH)
        await server._hooks.idle()
    turn = heard.turns[0]
    assert (turn.role, turn.source, turn.said_by) == ("assistant", "client", "browser")
    assert [t.said_by for t in heard.turns].count("browser") == 1
    # The LLM learns about them, but not as something it said itself.
    assert [m["role"] for m in heard.messages] == ["user", "user"]
    assert "50% off" in heard.messages[0]["content"]


async def test_a_browser_can_only_reach_its_own_call() -> None:
    app, server, _, _ = say_server()
    async with http(app) as c:
        sid, _ = await create(c)
        _, other = await create(c)
        await server.say(sid, "Hello?")
        line = (await _session(server, sid)).lines[0].id
        assert (await said(c, sid, other, "a1", text="Hi")).status_code == 401
        assert (await said(c, sid, other, line)).status_code == 401
        assert (await _session(server, sid)).history == []
        assert len((await _session(server, sid)).lines) == 1


async def test_a_browser_cannot_fill_the_history() -> None:
    app, _, _, _ = say_server()
    async with http(app) as c:
        sid, token = await create(c)
        answers = [(await said(c, sid, token, f"a{n}", text="Hi")).status_code for n in range(51)]
    assert answers == [200] * 50 + [429]


async def test_an_ended_call_takes_no_more_words() -> None:
    app, server, _, _ = say_server()
    async with http(app) as c:
        sid, token = await create(c)
        await server.end_session(sid)
        assert (await said(c, sid, token, "a1", text="Hi")).status_code == 410


def test_a_cut_off_answer_stays_when_a_line_follows_it() -> None:
    def turn(role: Any, text: str, **more: Any) -> TranscriptTurn:
        return TranscriptTurn(role, text, "anam", "brain", **more)

    turns = [
        turn("user", "Tell me."),
        turn("assistant", "It is", interrupted=True),
        turn("assistant", "One moment.", said_by="server"),
        turn("user", "Yes?"),
    ]
    assert [m["content"] for m in _brain_history(turns, retry_of_last_user=False)] == [
        "Tell me.",
        "It is\nOne moment.",
        "Yes?",
    ]
