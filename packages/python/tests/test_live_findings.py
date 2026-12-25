"""Problems only real provider calls showed."""

import asyncio
from collections.abc import AsyncIterator
from datetime import timedelta

import pytest
from fastapi import FastAPI
from test_server import brain_body, client, create, fixture

from ixylor_persona import (
    AnamSettings,
    BrainContext,
    PersonaServer,
    SessionStartError,
    build_persona,
)
from ixylor_persona.brain import ptt_text_hash
from ixylor_persona.brains.google import GoogleBrain
from ixylor_persona.marker import strip_noise
from ixylor_persona.models import PendingCommit, utcnow
from ixylor_persona.testing import FakeProviderAdapter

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
        # Only a browser that announces its holds may get the answer for words it did not commit.
        server._runs.hold_started(sid, "t1")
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


async def test_a_quickly_ended_call_does_not_block_the_users_next_one(monkeypatch) -> None:
    """Anam lists a new call only after some seconds; the user may have ended it by then."""
    listed = False
    adapter = FakeProviderAdapter("anam", token_only=True)
    owned_attempt = adapter.owned_attempt

    async def not_listed_yet(identifier: str, session_id: str) -> str | None:
        if not listed:
            raise ConnectionError("404: no such session yet")
        return await owned_attempt(identifier, session_id)

    monkeypatch.setattr(adapter, "owned_attempt", not_listed_yet)
    server = PersonaServer(
        brain=_hello,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={"anam": adapter},
        max_sessions_per_user=1,
    )
    server._claim_delays = (0.02,) * 50
    persona = build_persona(
        prompt="p", providers=["anam"], anam=AnamSettings(avatar_id="a", voice_id="v")
    )
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with client(app) as http, server.lifespan(app):
        grant = await server.create_session(persona, user_id="u1")
        call = adapter.open_anam_session(grant.credentials.session_token)  # type: ignore[union-attr]
        reported = await http.post(
            f"/persona/sessions/{grant.session_id}/provider-session",
            headers={"Authorization": f"Bearer {grant.client_token}"},
            json={"provider": "anam", "provider_session_id": call},
        )
        assert reported.status_code == 503  # the browser may retry, or be gone
        assert await server.end_session(grant.session_id) == "pending"
        listed = True
        for _ in range(100):
            if not await server.list_sessions():
                break
            await asyncio.sleep(0.02)
        assert call in adapter.stopped
        await server.create_session(persona, user_id="u1")


async def test_a_reported_call_that_is_not_ours_is_never_stopped() -> None:
    adapter = FakeProviderAdapter("anam", token_only=True)
    server = PersonaServer(
        brain=_hello,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={"anam": adapter},
    )
    server._claim_delays = (0.01, 0.01)
    persona = build_persona(
        prompt="p", providers=["anam"], anam=AnamSettings(avatar_id="a", voice_id="v")
    )
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with client(app) as http, server.lifespan(app):
        victim = await server.create_session(persona)
        call = adapter.open_anam_session(victim.credentials.session_token)  # type: ignore[union-attr]
        attacker = await server.create_session(persona)
        await http.post(
            f"/persona/sessions/{attacker.session_id}/provider-session",
            headers={"Authorization": f"Bearer {attacker.client_token}"},
            json={"provider": "anam", "provider_session_id": call},
        )
        await server.end_session(attacker.session_id)
        await asyncio.sleep(0.1)
        assert call not in adapter.stopped


async def _hello(_ctx: BrainContext) -> AsyncIterator[str]:
    yield "Hello"


async def test_a_new_hold_never_gets_the_previous_answer(monkeypatch) -> None:
    app, server, *_ = fixture()
    release = asyncio.Event()
    asked = asyncio.Event()

    async def long_answer(_ctx: BrainContext) -> AsyncIterator[str]:
        yield "The old answer"
        asked.set()
        await release.wait()

    monkeypatch.setattr(server, "_brain", long_answer)
    async with client(app) as http:
        grant = await create(http)
        sid = str(grant["session_id"])
        session = await server.store.get(sid)
        assert session
        session.input_mode = "push_to_talk"
        session.ptt_commits = [
            PendingCommit("t1", ptt_text_hash("First"), utcnow() + timedelta(seconds=30))
        ]
        first = asyncio.create_task(http.post(BRAIN, json=brain_body(sid, "First"), headers=AUTH))
        await asked.wait()
        held = await http.post(
            f"/persona/sessions/{sid}/turn",
            headers={"Authorization": f"Bearer {grant['client_token']}"},
            json={"action": "hold", "turn_id": "t2"},
        )
        assert held.status_code == 200
        for body in (
            brain_body(sid, "Wait"),
            brain_body(sid, "First"),
            _with_feedback(brain_body(sid), "Wait"),
        ):
            answer = await http.post(BRAIN, json=body, headers=AUTH)
            assert "The old answer" not in answer.text
        release.set()
        await first


async def test_anams_complaint_does_not_record_a_sentence_twice(monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr("ixylor_persona.brain._RETRY_WINDOW_SECONDS", 0.0)

    async def silent(_ctx: BrainContext) -> AsyncIterator[str]:
        if False:
            yield ""

    monkeypatch.setattr(server, "_brain", silent)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await http.post(BRAIN, json=brain_body(sid, "Hello?"), headers=AUTH)
        await asyncio.sleep(0.01)
        await http.post(BRAIN, json=_with_feedback(brain_body(sid), "Hello?"), headers=AUTH)
        session = await server.store.get(sid)
        assert session and [t.text for t in session.history] == ["Hello?"]


async def test_a_cancelled_start_does_not_lock_the_user_out() -> None:
    adapter = FakeProviderAdapter("anam", token_only=True)
    server = PersonaServer(
        brain=_hello,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={"anam": adapter},
        max_sessions_per_user=1,
        max_concurrent_sessions=2,
    )
    persona = build_persona(
        prompt="p", providers=["anam"], anam=AnamSettings(avatar_id="a", voice_id="v")
    )
    async with server.lifespan(FastAPI()):
        first = await server.create_session(persona, user_id="u1")
        with pytest.raises(SessionStartError, match="limit"):
            await server.create_session(persona, user_id="u1")
        await server.end_session(first.session_id)  # Anam was never opened
        second = await server.create_session(persona, user_id="u1")
        await server.end_session(second.session_id)


async def test_a_very_long_message_is_cut_and_a_broken_end_body_is_refused() -> None:
    app, _, _, _, seen, _ = fixture()
    async with client(app) as http:
        grant = await create(http)
        sid = str(grant["session_id"])
        await http.post(BRAIN, json=brain_body(sid, "a" * 50_000), headers=AUTH)
        assert len(seen[-1].messages[-1]["content"]) == 16_000
        for body in ("[" * 100_000, '{"client_token": "\\ud800"}'):
            ended = await http.post(
                f"/persona/sessions/{sid}/end", content=body[:15_000], headers={"Authorization": ""}
            )
            assert ended.status_code == 401


async def test_anams_silence_notice_is_not_something_the_user_said(monkeypatch) -> None:
    told: list[str] = []

    async def on_transcript(_sid: str, turn) -> None:
        told.append(f"{turn.role}: {turn.text}")

    app, server, _, _, seen, _ = fixture()
    monkeypatch.setattr(server, "_on_transcript", on_transcript)
    notice = "**User has been silent for 19 seconds.**"
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await http.post(BRAIN, json=brain_body(sid, "Hi"), headers=AUTH)
        answer = await http.post(BRAIN, json=brain_body(sid, notice), headers=AUTH)
        assert "Hello" in answer.text  # the LLM may still pick the conversation up again
        assert seen[-1].messages[-1] == {"role": "user", "content": notice}
        await server._hooks.idle()
        session = await server.store.get(sid)
        assert session
        assert [t.said_by for t in session.history if t.text == notice] == ["provider"]
        spoken = "I have been silent for 19 seconds."
        await http.post(BRAIN, json=brain_body(sid, spoken), headers=AUTH)
        await server._hooks.idle()
    users = [line for line in told if line.startswith("user")]
    assert users == ["user: Hi", f"user: {spoken}"]
