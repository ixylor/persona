"""Late, lost and repeated requests, unreachable providers and mixed versions."""

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from copy import deepcopy
from datetime import timedelta

import httpx
import pytest
from fastapi import FastAPI
from test_live_findings import AUTH, BRAIN, _hello, _with_feedback
from test_server import brain_body, client, create, fixture

from ixylor_persona import (
    AnamSettings,
    BrainContext,
    PersonaServer,
    SessionStartError,
    TavusSettings,
    build_persona,
)
from ixylor_persona._hooks import _HookDispatcher
from ixylor_persona._logging import _SAFE_EXTRAS
from ixylor_persona.brain import _brain_history, _repeats, ptt_text_hash
from ixylor_persona.contracts import _TurnRequest
from ixylor_persona.marker import strip_perception
from ixylor_persona.models import Attempt, PendingCommit, Session, utcnow
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.tavus import TavusAdapter
from ixylor_persona.testing import FakeProviderAdapter


async def _commit(server: PersonaServer, sid: str, text: str, turn_id: str = "t1") -> None:
    session = await server.store.get(sid)
    assert session
    session.input_mode = "push_to_talk"
    session.ptt_commits.append(
        PendingCommit(turn_id, ptt_text_hash(text), utcnow() + timedelta(seconds=30))
    )


async def _turn(http: httpx.AsyncClient, grant: dict, body: dict) -> None:
    answer = await http.post(
        f"/persona/sessions/{grant['session_id']}/turn",
        headers={"Authorization": f"Bearer {grant['client_token']}"},
        json=body,
    )
    assert answer.status_code == 200


def _says(text: str) -> Callable[[BrainContext], AsyncIterator[str]]:
    async def brain(_ctx: BrainContext) -> AsyncIterator[str]:
        yield text

    return brain


async def test_an_old_browser_never_gets_the_previous_answer_for_new_words(monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", _says("The old answer"))
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await _commit(server, sid, "First question")
        await http.post(BRAIN, json=brain_body(sid, "First question"), headers=AUTH)
        for body in (
            brain_body(sid, "Something entirely different"),
            _with_feedback(brain_body(sid), "Something entirely different"),
            brain_body(sid, "**Inaudible**"),
        ):
            answer = await http.post(BRAIN, json=body, headers=AUTH)
            assert "The old answer" not in answer.text
        # The same words, or a part of them, are still the committed turn.
        again = await http.post(BRAIN, json=brain_body(sid, "First"), headers=AUTH)
        assert "The old answer" in again.text


async def test_a_hold_that_arrives_after_its_commit_changes_nothing(monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", _says("My answer"))
    async with client(app) as http:
        grant = await create(http)
        sid = str(grant["session_id"])
        await _turn(http, grant, {"action": "mode", "mode": "push_to_talk"})
        await _turn(
            http,
            grant,
            {"action": "commit", "turn_id": "t1", "text_sha256": ptt_text_hash("Question")},
        )
        await http.post(BRAIN, json=brain_body(sid, "Question"), headers=AUTH)
        await _turn(http, grant, {"action": "hold", "turn_id": "t1"})
        answer = await http.post(
            BRAIN, json=_with_feedback(brain_body(sid), "Question"), headers=AUTH
        )
        assert "My answer" in answer.text


async def test_a_later_turn_retires_an_older_unanswered_commit(monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", _says("Answer"))
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await _commit(server, sid, "First", "t1")
        await _commit(server, sid, "Second", "t2")
        assert (
            "Answer" in (await http.post(BRAIN, json=brain_body(sid, "Second"), headers=AUTH)).text
        )
        late = await http.post(BRAIN, json=brain_body(sid, "First"), headers=AUTH)
        assert "Answer" not in late.text


async def _drop_and_repeat(monkeypatch, *, finished: bool, repeat: str) -> tuple[int, str, list]:
    """Answer one committed turn, lose the provider's request, and let it ask again."""
    app, server, *_ = fixture()
    calls = 0
    begun = asyncio.Event()

    async def brain(_ctx: BrainContext) -> AsyncIterator[str]:
        nonlocal calls
        calls += 1
        if calls == 1 and not finished:
            begun.set()
            await asyncio.sleep(30)
        yield "The answer"

    monkeypatch.setattr(server, "_brain", brain)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await _commit(server, sid, "I would like a raise")
        request = asyncio.create_task(
            http.post(BRAIN, json=brain_body(sid, "I would like a raise"), headers=AUTH)
        )
        if finished:
            await request
            generation = server._runs._recent[sid]
            server._runs.dropped(generation)
        else:
            await begun.wait()
            generation = server._runs._active[sid][0]
            server._runs.dropped(generation)
            generation.cancel()
            await request
        again = await http.post(BRAIN, json=brain_body(sid, repeat), headers=AUTH)
        session = await server.store.get(sid)
        assert session
        return calls, again.text, [t.role for t in session.history if not t.interrupted]


async def test_a_finished_answer_is_repeated_and_not_generated_again(monkeypatch) -> None:
    calls, text, roles = await _drop_and_repeat(
        monkeypatch, finished=True, repeat="I would like a raise"
    )
    assert (calls, roles) == (1, ["user", "assistant"])
    assert "The answer" in text


async def test_a_lost_request_repeated_with_fewer_words_is_answered(monkeypatch) -> None:
    _, text, _ = await _drop_and_repeat(monkeypatch, finished=False, repeat="I would like")
    assert "The answer" in text


def test_words_without_spaces_are_recognised_as_a_repeat() -> None:
    assert _repeats("加薪", "我想要加薪")
    assert not _repeats("你好", "我想要加薪")
    assert not _repeats("rais", "I want a raise")


async def test_perception_is_removed_before_long_text_is_cut(monkeypatch) -> None:
    app, server, _, _, seen, _ = fixture()
    async with client(app) as http:
        grant = await create(http, persona="tavus") if False else await create(http)
        sid = str(grant["session_id"])
        session = await server.store.get(sid)
        assert session
        text = "Hello <camera_timeline>" + "secret " * 20_000
        session.provider = "tavus"
        for attempt in session.attempts:
            attempt.provider = "tavus"
        for body in (text + "</camera_timeline>", text):
            await http.post(BRAIN, json=brain_body(sid, body), headers=AUTH)
        assert seen
        assert all("secret" not in str(ctx.messages) for ctx in seen)


def test_perception_blocks_are_removed_quickly() -> None:
    assert strip_perception("a <user_mood>x</user_mood> b <user_mood>y</user_mood>") == "a  b"
    assert strip_perception("1 < 2 <user_a>open") == "1 < 2 <user_a>open"
    strip_perception("<user_a>" * 8_000)  # quadratic matching would take many seconds


async def test_a_long_push_to_talk_turn_is_still_admitted() -> None:
    app, server, _, _, seen, _ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await _commit(server, sid, "word " * 5_000)
        answer = await http.post(BRAIN, json=brain_body(sid, "word " * 5_000), headers=AUTH)
        assert "Hello" in answer.text
        assert len(seen[-1].messages[-1]["content"]) <= 16_000


async def test_an_answer_whose_brain_swallows_the_cancellation_is_interrupted(monkeypatch) -> None:
    app, server, *_ = fixture()
    begun = asyncio.Event()

    async def brain(_ctx: BrainContext) -> AsyncIterator[str]:
        yield "Half an ans"
        begun.set()
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            return

    monkeypatch.setattr(server, "_brain", brain)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        request = asyncio.create_task(http.post(BRAIN, json=brain_body(sid, "One"), headers=AUTH))
        await begun.wait()
        await server._runs.supersede(sid)
        await request
        session = await server.store.get(sid)
        assert session
        assert [t.interrupted for t in session.history if t.role == "assistant"] == [True]


async def test_a_finished_answer_survives_a_new_turn_while_it_is_saved(monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", _says("Complete"))
    saving = asyncio.Event()
    append = server.store.append_turn

    async def slow(sid: str, turn) -> None:
        if turn.role == "assistant":
            saving.set()
            await asyncio.sleep(0.05)
        await append(sid, turn)

    monkeypatch.setattr(server.store, "append_turn", slow)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        request = asyncio.create_task(http.post(BRAIN, json=brain_body(sid, "One"), headers=AUTH))
        await saving.wait()
        await server._runs.supersede(sid)
        await request
        session = await server.store.get(sid)
        assert session
        said = [t for t in session.history if t.role == "assistant"]
        assert [(t.text, t.interrupted) for t in said] == [("Complete", False)]


async def test_ending_a_call_stores_what_a_stubborn_brain_had_said(monkeypatch) -> None:
    app, server, *_ = fixture()
    begun = asyncio.Event()
    release = asyncio.Event()

    async def brain(_ctx: BrainContext) -> AsyncIterator[str]:
        yield "Partly said"
        begun.set()
        while not release.is_set():
            try:
                await release.wait()
            except asyncio.CancelledError:
                continue
        yield " and too late"

    monkeypatch.setattr(server, "_brain", brain)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        request = asyncio.create_task(http.post(BRAIN, json=brain_body(sid, "One"), headers=AUTH))
        await begun.wait()
        await server._runs.cancel_session(sid, 0.05)
        session = await server.store.get(sid)
        assert session
        said = [t for t in session.history if t.role == "assistant"]
        assert [(t.text, t.interrupted) for t in said] == [("Partly said", True)]
        release.set()
        await request
        assert len(_brain_history(session.history, retry_of_last_user=False)) == 2


def _two_providers(**options) -> tuple[PersonaServer, FakeProviderAdapter, FakeProviderAdapter]:
    anam, tavus = FakeProviderAdapter("anam"), FakeProviderAdapter("tavus")
    server = PersonaServer(
        brain=_hello,
        public_base_url="https://host",
        brain_secret="secret",
        tavus_callback_secret="other",
        adapters={"anam": anam, "tavus": tavus},
        **options,
    )
    return server, anam, tavus


def _persona():
    return build_persona(
        prompt="p",
        providers=["anam", "tavus"],
        anam=AnamSettings(avatar_id="a", voice_id="v"),
        tavus=TavusSettings(face_id="f"),
    )


async def _on_second_provider(server: PersonaServer, sid: str) -> None:
    session = await server.store.get(sid)
    assert session
    first = session.attempts[0]
    second = deepcopy(first)
    second.provider, second.provider_session_id = "tavus", "live-tavus"
    first.stop_state = "pending"
    session.provider = "tavus"
    session.attempts.append(second)
    await server.store.update(session)


async def test_an_unreachable_provider_does_not_keep_the_current_call_running(monkeypatch) -> None:
    server, anam, tavus = _two_providers()
    monkeypatch.setattr(server, "_cleanup_deadline_seconds", 0.2)

    async def hang(_provider_id: str) -> None:
        await asyncio.sleep(30)

    async with server.lifespan(FastAPI()):
        grant = await server.create_session(_persona())
        await _on_second_provider(server, grant.session_id)
        monkeypatch.setattr(anam, "stop", hang)
        await server.end_session(grant.session_id)
        assert "live-tavus" in tavus.stopped
        monkeypatch.undo()


async def test_shutdown_stops_the_call_while_an_older_one_is_verified(monkeypatch) -> None:
    server, anam, tavus = _two_providers()
    monkeypatch.setattr(server, "_claim_delays", (0.0,))
    monkeypatch.setattr(server, "_shutdown_timeout_seconds", 0.3)
    checking = asyncio.Event()

    async def hang(_provider_id: str, _sid: str) -> str | None:
        checking.set()
        await asyncio.sleep(30)
        return None

    async with server.lifespan(FastAPI()):
        grant = await server.create_session(_persona())
        await _on_second_provider(server, grant.session_id)
        session = await server.store.get(grant.session_id)
        assert session
        session.attempts[0].provider_session_id = None
        monkeypatch.setattr(anam, "owned_attempt", hang, raising=False)
        server._keep_claim(grant.session_id, "reported")
        await checking.wait()
    assert "live-tavus" in tavus.stopped


async def test_each_reported_call_is_verified(monkeypatch) -> None:
    server, *_ = _two_providers()
    monkeypatch.setattr(server, "_claim_delays", (0.0,))
    checked = []

    async def bind(_sid: str, provider_id: str) -> None:
        checked.append(provider_id)

    monkeypatch.setattr(server, "_bind_anam", bind)
    server._keep_claim("ps_1", "first")
    server._keep_claim("ps_1", "second")
    server._keep_claim("ps_1", "second")
    await asyncio.gather(*server._background_tasks)
    assert sorted(checked) == ["first", "second"]


async def test_ended_is_reported_after_the_store_recovers(monkeypatch) -> None:
    events = []

    async def on_event(_sid: str, event: str) -> None:
        events.append(event)

    server, *_ = _two_providers(on_session_event=on_event)
    async with server.lifespan(FastAPI()):
        grant = await server.create_session(_persona())
        update = server.store.update

        async def broken(_session) -> None:
            raise OSError("down")

        monkeypatch.setattr(server.store, "update", broken)
        with pytest.raises(OSError, match="down"):
            await server.end_session(grant.session_id)
        monkeypatch.setattr(server.store, "update", update)
        await server.end_session(grant.session_id)
        await server.end_session(grant.session_id)
        await server._hooks.idle()
    assert events.count("ended") == 1


async def test_one_user_cannot_take_every_place_with_unopened_calls() -> None:
    server = PersonaServer(
        brain=_hello,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={"anam": FakeProviderAdapter("anam", token_only=True)},
        max_sessions_per_user=1,
        max_concurrent_sessions=3,
    )
    persona = build_persona(
        prompt="p", providers=["anam"], anam=AnamSettings(avatar_id="a", voice_id="v")
    )
    async with server.lifespan(FastAPI()):
        for _ in range(2):
            grant = await server.create_session(persona, user_id="u1")
            await server.end_session(grant.session_id)
        with pytest.raises(SessionStartError) as refused:
            await server.create_session(persona, user_id="u1")
        assert refused.value.code == "user_session_limit"
        await server.create_session(persona, user_id="u2")


async def test_a_hook_that_ignores_cancellation_blocks_nothing() -> None:
    hooks = _HookDispatcher(timeout=0.02)
    release = asyncio.Event()
    later = asyncio.Event()

    async def stubborn() -> None:
        while not release.is_set():
            try:
                await release.wait()
            except asyncio.CancelledError:
                continue

    async def ended() -> None:
        later.set()

    hooks.dispatch("on_transcript", stubborn, session_id="s")
    hooks.dispatch("on_session_event", ended, session_id="s")
    await asyncio.wait_for(later.wait(), 3)
    hooks.dispatch("on_transcript", stubborn, session_id="s")
    await asyncio.wait_for(hooks.close(0.0), 3)
    release.set()


async def test_a_huge_number_in_an_end_body_is_refused() -> None:
    app, *_ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        answer = await http.post(
            f"/persona/sessions/{sid}/end", content="9" * 6_000, headers={"Authorization": ""}
        )
        assert answer.status_code == 401


def test_the_published_contract_and_logs_cover_the_new_fields() -> None:
    _TurnRequest.model_validate({"action": "hold", "turn_id": "t1"})
    assert "count" in _SAFE_EXTRAS
    assert json.dumps(_TurnRequest.model_json_schema()).count('"hold"')


async def test_a_failing_store_never_keeps_calls_running_at_shutdown(monkeypatch) -> None:
    server, _, tavus = _two_providers(max_concurrent_sessions=3)
    monkeypatch.setattr("ixylor_persona.brain._FINALIZE_TIMEOUT_SECONDS", 0.05)
    generation_like = asyncio.Event()

    async def broken(_sid: str, _turn) -> None:
        raise OSError("down")

    async def stubborn(_ctx: BrainContext) -> AsyncIterator[str]:
        yield "Partly"
        while not generation_like.is_set():
            try:
                await generation_like.wait()
            except asyncio.CancelledError:
                continue

    monkeypatch.setattr(server, "_brain", stubborn)
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with client(app) as http:
        grant = await server.create_session(_persona())
        await _on_second_provider(server, grant.session_id)
        request = asyncio.create_task(
            http.post(BRAIN, json=brain_body(grant.session_id, "One"), headers=AUTH)
        )
        await asyncio.sleep(0.05)
        monkeypatch.setattr(server.store, "append_turn", broken)
        await server._runs.cancel_all(0.05)
        generation_like.set()
        await request
    assert "live-tavus" in tavus.stopped


async def test_a_call_with_two_unopened_attempts_counts_for_its_user() -> None:
    server, *_ = _two_providers(max_sessions_per_user=1, max_concurrent_sessions=9)
    async with server.lifespan(FastAPI()):
        grant = await server.create_session(_persona(), user_id="u1")
        session = await server.store.get(grant.session_id)
        assert session
        session.attempts[0].provider_session_id = None
        session.attempts.append(deepcopy(session.attempts[0]))
        await server.end_session(grant.session_id)
        with pytest.raises(SessionStartError):
            await server.create_session(_persona(), user_id="u1")


async def test_ended_is_reported_when_the_watchdog_finishes_the_cleanup(monkeypatch) -> None:
    events = []

    async def on_event(_sid: str, event: str) -> None:
        events.append(event)

    server, *_ = _two_providers(on_session_event=on_event)
    async with server.lifespan(FastAPI()):
        grant = await server.create_session(_persona())
        update = server.store.update

        async def broken(_session) -> None:
            raise OSError("down")

        monkeypatch.setattr(server.store, "update", broken)
        for _ in range(2):  # still failing: nobody is told yet
            with pytest.raises(OSError, match="down"):
                await server.end_session(grant.session_id)
        await server._hooks.idle()
        assert "ended" not in events
        monkeypatch.setattr(server.store, "update", update)
        session = await server.store.get(grant.session_id)
        assert session
        await server._settle_stops(session)
        await server._hooks.idle()
    assert events.count("ended") == 1


async def test_a_turn_overtaken_by_a_new_hold_is_recorded_but_not_answered(monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", _says("Answer"))
    async with client(app) as http:
        grant = await create(http)
        sid = str(grant["session_id"])
        await _turn(http, grant, {"action": "mode", "mode": "push_to_talk"})
        for turn_id, text in (("t1", "First"), ("t2", "Second")):
            await _turn(http, grant, {"action": "hold", "turn_id": turn_id, "seq": int(turn_id[1])})
            if turn_id == "t2":
                late = await http.post(BRAIN, json=brain_body(sid, "First"), headers=AUTH)
                assert "Answer" not in late.text
            await _turn(
                http,
                grant,
                {"action": "commit", "turn_id": turn_id, "text_sha256": ptt_text_hash(text)},
            )
        answer = await http.post(BRAIN, json=brain_body(sid, "Second"), headers=AUTH)
        assert "Answer" in answer.text
        session = await server.store.get(sid)
        assert session
        assert [t.text for t in session.history] == ["First", "Second", "Answer"]


async def test_an_announcement_overtaken_by_a_newer_one_changes_nothing(monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", _says("My answer"))
    async with client(app) as http:
        grant = await create(http)
        sid = str(grant["session_id"])
        await _turn(http, grant, {"action": "mode", "mode": "push_to_talk"})
        await _turn(http, grant, {"action": "hold", "turn_id": "t2", "seq": 2})
        await _turn(
            http,
            grant,
            {"action": "commit", "turn_id": "t2", "text_sha256": ptt_text_hash("Question")},
        )
        await http.post(BRAIN, json=brain_body(sid, "Question"), headers=AUTH)
        await _turn(http, grant, {"action": "hold", "turn_id": "cancelled", "seq": 1})
        again = await http.post(BRAIN, json=brain_body(sid, "Question"), headers=AUTH)
        assert "My answer" in again.text


def test_accented_words_are_not_parts_of_each_other() -> None:
    assert not _repeats("sí", "así")
    assert _repeats("sí", "así que sí")


async def test_a_late_disconnect_does_not_bring_back_an_older_providers_answer(
    monkeypatch,
) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", _says("Old provider"))
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await _commit(server, sid, "Question")
        await http.post(BRAIN, json=brain_body(sid, "Question"), headers=AUTH)
        generation = server._runs._recent[sid]
        await server._runs.cancel_session(sid)
        server._runs.dropped(generation)
        again = await http.post(BRAIN, json=brain_body(sid, "Question"), headers=AUTH)
        assert "Old provider" not in again.text


def test_many_different_open_blocks_are_read_quickly() -> None:
    text = "".join(f"<user_{n}>" for n in range(40_000))
    began = asyncio.new_event_loop().time()
    strip_perception(text)
    assert asyncio.new_event_loop().time() - began < 2


async def test_an_answer_cut_by_a_swallowed_timeout_is_not_complete(monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_idle_timeout_seconds", 0.05, raising=False)

    async def brain(_ctx: BrainContext) -> AsyncIterator[str]:
        yield "Half"
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            return

    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        from starlette.requests import Request

        from ixylor_persona.brain import handle_brain

        body = json.dumps(brain_body(sid, "One")).encode()

        async def receive():
            return {"type": "http.request", "body": body, "more_body": False}

        request = Request({"type": "http", "method": "POST", "headers": []}, receive)
        response = await handle_brain(request, server.store, brain, idle_timeout_seconds=0.05)
        _ = [chunk async for chunk in response.body_iterator]
        session = await server.store.get(sid)
        assert session
        assert [t.interrupted for t in session.history if t.role == "assistant"] == [True]


async def test_a_complete_answer_stays_complete_when_saving_it_is_slow(monkeypatch) -> None:
    told = []

    async def on_transcript(_sid: str, turn) -> None:
        told.append((turn.role, turn.interrupted))

    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", _says("Complete"))
    monkeypatch.setattr(server, "_on_transcript", on_transcript)
    release = asyncio.Event()

    async def slow(_self) -> bool:
        await release.wait()
        return False

    monkeypatch.setattr("ixylor_persona.brain._Generation._is_stale", slow)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        request = asyncio.create_task(http.post(BRAIN, json=brain_body(sid, "One"), headers=AUTH))
        await asyncio.sleep(0.05)
        await server._runs.supersede(sid, 0.05)
        release.set()
        await request
        await server._hooks.idle()
        session = await server.store.get(sid)
        assert session
        said = [(t.text, t.interrupted) for t in session.history if t.role == "assistant"]
        assert said == [("Complete", False)]
    assert told == [("user", False), ("assistant", False)]


async def test_shutdown_cancels_hooks_left_behind_earlier() -> None:
    hooks = _HookDispatcher(timeout=0.02)
    cancelled = 0
    release = asyncio.Event()

    async def stubborn() -> None:
        nonlocal cancelled
        while not release.is_set():
            try:
                await release.wait()
            except asyncio.CancelledError:
                cancelled += 1

    hooks.dispatch("on_transcript", stubborn, session_id="s")
    await hooks.idle()
    before = cancelled
    await hooks.close(0.0)
    await asyncio.sleep(0)
    assert cancelled > before
    release.set()


async def test_a_manual_switch_leaves_time_for_the_old_provider_to_stop() -> None:
    server, *_ = _two_providers()
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with client(app) as http:
        grant = await server.create_session(_persona())
        session = await server.store.get(grant.session_id)
        assert session
        session.deadline_at = utcnow() + timedelta(seconds=18)
        answer = await http.post(
            f"/persona/sessions/{grant.session_id}/failover",
            headers={"Authorization": f"Bearer {grant.client_token}"},
            json={"from_provider": "anam", "reason": "manual"},
        )
        assert answer.status_code == 409
        assert "deadline_reached" in answer.text
        assert session.attempts[0].stop_state == "none"


async def test_shutdown_asks_every_call_to_stop_at_once(monkeypatch) -> None:
    server, anam, tavus = _two_providers(max_concurrent_sessions=20)
    monkeypatch.setattr(server, "_shutdown_timeout_seconds", 0.3)

    async def hang(_provider_id: str) -> None:
        await asyncio.sleep(30)

    monkeypatch.setattr(anam, "stop", hang)
    async with server.lifespan(FastAPI()):
        for _ in range(server._cleanup_concurrency):
            await server.create_session(_persona())
        only_tavus = build_persona(
            prompt="p", providers=["tavus"], tavus=TavusSettings(face_id="f")
        )
        await server.create_session(only_tavus)
    assert len(tavus.stopped) == 1


async def test_the_watchdog_ends_a_call_whose_end_was_never_stored(monkeypatch) -> None:
    events = []

    async def on_event(_sid: str, event: str) -> None:
        events.append(event)

    server, _, tavus = _two_providers(on_session_event=on_event)
    get = server.store.get

    async def detached(sid: str):
        return deepcopy(await get(sid))

    async def broken(_session) -> None:
        raise OSError("down")

    async def unreachable(_provider_id: str) -> None:
        raise OSError("down")

    async def write(session) -> None:
        server.store._sessions[session.id] = deepcopy(session)

    async with server.lifespan(FastAPI()):
        grant = await server.create_session(_persona())
        await _on_second_provider(server, grant.session_id)
        monkeypatch.setattr(server.store, "get", detached)
        monkeypatch.setattr(server.store, "update", broken)
        stop = tavus.stop
        monkeypatch.setattr(tavus, "stop", unreachable)
        monkeypatch.setattr(server, "_stop_retry_delays", (0.0,))
        with pytest.raises(OSError, match="down"):
            await server.end_session(grant.session_id)
        monkeypatch.setattr(server.store, "update", write)
        monkeypatch.setattr(tavus, "stop", stop)
        await server._sweep_session(grant.session_id)
        await server._hooks.idle()
        session = await get(grant.session_id)
        assert session
        assert session.status == "ended"
        assert "live-tavus" in tavus.stopped
    assert events.count("ended") == 1


@pytest.mark.parametrize("again", ["t1", "t2"])
async def test_the_newest_commit_of_the_same_words_is_answered(again: str, monkeypatch) -> None:
    app, server, *_ = fixture()
    monkeypatch.setattr(server, "_brain", _says("Answer"))
    async with client(app) as http:
        grant = await create(http)
        sid = str(grant["session_id"])
        commit = {"action": "commit", "turn_id": "t1", "text_sha256": ptt_text_hash("Yes")}
        await _turn(http, grant, {"action": "mode", "mode": "push_to_talk"})
        await _turn(http, grant, {"action": "hold", "turn_id": "t1", "seq": 1})
        await _turn(http, grant, commit)
        await _turn(http, grant, {"action": "hold", "turn_id": "t2", "seq": 2})
        # Either a second "Yes", or the second hold is cancelled and the first turn sent again.
        await _turn(http, grant, {**commit, "turn_id": again})
        answer = await http.post(BRAIN, json=brain_body(sid, "Yes"), headers=AUTH)
        assert "Answer" in answer.text


async def test_a_switch_that_runs_out_of_time_midway_says_so() -> None:
    server, *_ = _two_providers()
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with client(app) as http:
        grant = await server.create_session(_persona())
        stop_current = server._stop_current

        async def slow(session, reason: str) -> None:
            await stop_current(session, reason)
            session.deadline_at = utcnow() + timedelta(seconds=5)

        server._stop_current = slow  # type: ignore[method-assign]
        answer = await http.post(
            f"/persona/sessions/{grant.session_id}/failover",
            headers={"Authorization": f"Bearer {grant.client_token}"},
            json={"from_provider": "anam", "reason": "manual"},
        )
        assert answer.status_code == 409
        assert "switch_out_of_time" in answer.text
        session = await server.store.get(grant.session_id)
        assert session
        assert session.status == "ended"


async def test_a_call_whose_end_was_not_stored_cannot_start_a_provider_again(monkeypatch) -> None:
    server, *_ = _two_providers()
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with client(app) as http:
        grant = await server.create_session(_persona())
        server._unreported_ends.add(grant.session_id)  # the store still says "active"
        answer = await http.post(
            f"/persona/sessions/{grant.session_id}/failover",
            headers={"Authorization": f"Bearer {grant.client_token}"},
            json={"from_provider": "anam", "reason": "manual"},
        )
    assert answer.status_code == 410


@pytest.mark.parametrize("provider", ["anam", "tavus"])
async def test_a_provider_without_credit_is_down_and_the_next_one_starts(
    provider: str, monkeypatch, caplog
) -> None:
    server, anam, tavus = _two_providers()
    broke, other = (anam, tavus) if provider == "anam" else (tavus, anam)
    order = [broke.name, other.name]
    refusal = httpx.HTTPStatusError(
        "402",
        request=httpx.Request("POST", "https://provider.invalid"),
        response=httpx.Response(402, json={"code": "quota_exhausted"}),
    )

    async def refuse(_session, _persona) -> dict[str, str]:
        raise refusal

    monkeypatch.setattr(broke, "start", refuse)
    real = (
        AnamAdapter("key", "llm")
        if provider == "anam"
        else TavusAdapter("k", "s", "c", "https://host")
    )
    monkeypatch.setattr(broke, "classify_error", real.classify_error)
    persona = _persona().model_copy(deep=True)
    persona.failover.order = order  # type: ignore[assignment]
    async with server.lifespan(FastAPI()):
        grant = await server.create_session(persona)
        assert grant.provider == other.name
    refused = [r for r in caplog.records if r.message == "provider.start.failed"]
    assert [(r.provider, r.status_code) for r in refused] == [(broke.name, 402)]  # type: ignore[attr-defined]


async def test_tavus_without_credit_is_a_clear_refusal() -> None:
    http = httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda _r: httpx.Response(402, json={"code": "quota_exhausted"})
        )
    )
    adapter = TavusAdapter("key", "secret", "callback", "https://host", client=http)
    persona = _persona()
    session = Session("ps_" + "a" * 26, persona, "tavus", attempts=[Attempt("tavus", key="a" * 12)])
    with pytest.raises(httpx.HTTPStatusError):
        await adapter._start_conversation(session, persona, "pal")
    await http.aclose()
