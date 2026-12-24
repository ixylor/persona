"""Problems only real provider calls showed."""

import asyncio
from collections.abc import AsyncIterator
from datetime import timedelta

import pytest
from test_server import brain_body, client, create, fixture

from ixylor_persona import BrainContext
from ixylor_persona.brain import ptt_text_hash
from ixylor_persona.brains.google import GoogleBrain
from ixylor_persona.marker import strip_noise
from ixylor_persona.models import PendingCommit, utcnow

BRAIN = "/persona/brain/chat/completions"
AUTH = {"Authorization": "Bearer secret"}


def test_gemini_uses_the_api_version_that_serves_latest_models() -> None:
    brain = GoogleBrain(model="gemini-flash-latest", api_key="key")
    assert brain._client._api_client._http_options.api_version == "v1beta"


@pytest.mark.parametrize(
    ("heard", "spoken"),
    [
        ("**Inaudible** I would like a raise.", "I would like a raise."),
        ("Hello [inaudible] there (Inaudible)", "Hello there"),
        ("The recording was inaudible.", "The recording was inaudible."),
        ("**Inaudible**", ""),
    ],
)
def test_noise_marks_are_not_speech(heard: str, spoken: str) -> None:
    assert strip_noise(heard) == spoken


@pytest.mark.parametrize("mode", ["hands_free", "push_to_talk"])
async def test_the_brain_and_the_history_get_only_what_was_said(mode: str) -> None:
    app, server, _, _, seen, _ = fixture()
    heard = "**Inaudible** I would like a raise."
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        session = await server.store.get(sid)
        assert session
        session.input_mode = mode  # type: ignore[assignment]
        # A 0.4.2 browser commits the text with the mark still in it.
        session.ptt_commits = [
            PendingCommit("t1", ptt_text_hash(heard), utcnow() + timedelta(seconds=30))
        ]
        answer = await http.post(BRAIN, json=brain_body(sid, heard), headers=AUTH)
        assert "Hello" in answer.text
        assert seen[-1].messages[-1]["content"] == "I would like a raise."
        assert session.history[0].text == "I would like a raise."


FEEDBACK = "Validation feedback:\nPlease return text.\n\nFix the errors and try again"


def _with_feedback(body: dict, *spoken: str) -> dict:
    """The request Anam makes when it got silence: everything heard, then its own complaint."""
    body["messages"] = [
        *[m for m in body["messages"] if m["role"] == "system"],
        *({"role": "user", "content": text} for text in (*spoken, FEEDBACK)),
    ]
    return body


async def test_anams_retry_of_a_silent_reply_gets_the_answer_to_the_committed_turn(
    monkeypatch,
) -> None:
    app, server, *_ = fixture()
    asked = asyncio.Event()
    release = asyncio.Event()

    async def slow_llm(ctx: BrainContext) -> AsyncIterator[str]:
        asked.set()
        await release.wait()
        yield "Answer to " + ctx.messages[-1]["content"]

    monkeypatch.setattr(server, "_brain", slow_llm)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        session = await server.store.get(sid)
        assert session
        session.input_mode = "push_to_talk"
        early = await http.post(BRAIN, json=brain_body(sid, "I would like"), headers=AUTH)
        assert "Answer" not in early.text  # still holding the button: silence
        session.ptt_commits = [
            PendingCommit("t1", ptt_text_hash("I would like a raise"), utcnow() + timedelta(30))
        ]
        real = asyncio.create_task(
            http.post(BRAIN, json=brain_body(sid, "I would like a raise"), headers=AUTH)
        )
        await asked.wait()
        retry = asyncio.create_task(
            http.post(BRAIN, json=_with_feedback(brain_body(sid), "I would like"), headers=AUTH)
        )
        await asyncio.sleep(0.05)
        release.set()
        assert "Answer to I would like a raise" in (await real).text
        assert "Answer to I would like a raise" in (await retry).text
        assert [(t.role, t.text) for t in session.history] == [
            ("user", "I would like a raise"),
            ("assistant", "Answer to I would like a raise"),
        ]


async def test_anams_retry_is_silent_when_nothing_was_committed() -> None:
    app, server, *_ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        session = await server.store.get(sid)
        assert session
        session.input_mode = "push_to_talk"
        body = _with_feedback(brain_body(sid), "I would like")
        assert "Hello" not in (await http.post(BRAIN, json=body, headers=AUTH)).text
        assert not session.history


async def test_anams_complaint_is_never_taken_for_speech_when_hands_free() -> None:
    app, server, _, _, seen, _ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        body = _with_feedback(brain_body(sid), "I would like a raise")
        await http.post(BRAIN, json=body, headers=AUTH)
        session = await server.store.get(sid)
        assert session
        assert [t.text for t in session.history if t.role == "user"] == ["I would like a raise"]
        assert seen[-1].messages[-1]["content"] == "I would like a raise"


@pytest.mark.parametrize(
    "late",
    [
        "I think I deserve a raise.",  # its own transcript of the same words
        "i think i deserve",
        "**Inaudible**",
        "I",  # the last sound before the button came up
        "and",
    ],
)
@pytest.mark.parametrize("answered", [False, True])
async def test_a_late_echo_of_the_committed_words_gets_the_same_answer(
    late: str, answered: bool, monkeypatch
) -> None:
    calls = 0

    app, server, *_ = fixture()
    asked, release = asyncio.Event(), asyncio.Event()

    async def llm(_ctx: BrainContext) -> AsyncIterator[str]:
        nonlocal calls
        calls += 1
        asked.set()
        await release.wait()
        yield "The answer"

    monkeypatch.setattr(server, "_brain", llm)
    said = "I think I deserve a raise. Really, I think so."
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        session = await server.store.get(sid)
        assert session
        session.input_mode = "push_to_talk"
        session.ptt_commits = [
            PendingCommit("t1", ptt_text_hash(said), utcnow() + timedelta(seconds=30))
        ]
        if answered:
            release.set()
        real = asyncio.create_task(http.post(BRAIN, json=brain_body(sid, said), headers=AUTH))
        await asked.wait()
        if answered:
            await real
        echo = asyncio.create_task(http.post(BRAIN, json=brain_body(sid, late), headers=AUTH))
        await asyncio.sleep(0.05)
        release.set()
        assert "The answer" in (await real).text
        assert "The answer" in (await echo).text
        assert calls == 1
        assert [t.text for t in session.history] == [said, "The answer"]


async def test_new_words_said_later_do_not_get_the_old_answer(monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr("ixylor_persona.brain._TRAILING_SPEECH_SECONDS", 0.0)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        session = await server.store.get(sid)
        assert session
        session.input_mode = "push_to_talk"
        session.ptt_commits = [
            PendingCommit("t1", ptt_text_hash("First"), utcnow() + timedelta(seconds=30))
        ]
        first = await http.post(BRAIN, json=brain_body(sid, "First"), headers=AUTH)
        assert "Hello" in first.text
        await asyncio.sleep(0.01)
        other = await http.post(BRAIN, json=brain_body(sid, "Something new"), headers=AUTH)
        assert "Hello" not in other.text
