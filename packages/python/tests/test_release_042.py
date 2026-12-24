"""Regression coverage for the 0.4.1 server review."""

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from datetime import timedelta
from pathlib import Path

import httpx
import pytest
import respx
from starlette.responses import StreamingResponse
from test_brain_failures import request_for
from test_brain_fallback import answer, context
from test_review_focused import signed
from test_server import brain_body, client, create, fixture

from ixylor_persona import BrainContext
from ixylor_persona._hooks import _HookDispatcher
from ixylor_persona.brain import BrainRuns, handle_brain, ptt_text_hash
from ixylor_persona.brains import FallbackBrain, LLMError
from ixylor_persona.config import load_personas
from ixylor_persona.contracts import SCHEMAS
from ixylor_persona.models import PendingCommit, TranscriptTurn, utcnow
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.base import AmbiguousStartError
from ixylor_persona.providers.tavus import TavusAdapter
from ixylor_persona.testing import FakeProviderAdapter

BRAIN = "/persona/brain/chat/completions"
BRAIN_AUTH = {"Authorization": "Bearer secret"}
WEBHOOK = "/persona/webhooks/tavus"


async def test_failover_checks_attempt_before_replaying_or_switching() -> None:
    app, server, _, tavus, _, _ = fixture()
    async with client(app) as http:
        grant = await create(http)
        sid = str(grant["session_id"])
        path = f"/persona/sessions/{sid}/failover"
        first = {
            "from_provider": "anam",
            "reason": "manual",
            "target": "tavus",
            "expected_attempt": grant["attempt"],
        }
        switched = await http.post(path, json=first)
        assert switched.status_code == 200
        assert (await http.post(path, json=first)).json() == switched.json()
        different = await http.post(path, json={**first, "reason": "stall"})
        returned = await http.post(
            path,
            json={
                "from_provider": "tavus",
                "reason": "manual",
                "expected_attempt": 2,
            },
        )
        assert returned.json()["attempt"] == 3
        stale = await http.post(path, json=first)
        for response in (different, stale):
            assert response.status_code == 409
            assert response.json() == {"detail": {"error": "stale_attempt"}}
        current = await server.store.get(sid)
        assert current and len(current.attempts) == 3
        assert tavus.stopped == ["c1"]


@pytest.mark.parametrize("status", ["active", "ended"])
async def test_tavus_ambiguous_400_requires_provider_confirmation(status: str) -> None:
    with respx.mock:
        respx.post("https://tavusapi.com/v2/conversations/c1/end").respond(
            400, json={"message": "Conversation could not be ended"}
        )
        lookup = respx.get("https://tavusapi.com/v2/conversations/c1").respond(
            json={"conversation_id": "c1", "status": status}
        )
        async with httpx.AsyncClient() as http:
            adapter = TavusAdapter("key", "", "", "https://host", client=http)
            if status == "ended":
                await adapter.stop("c1")
            else:
                with pytest.raises(httpx.HTTPStatusError, match="400"):
                    await adapter.stop("c1")
        assert lookup.call_count == 1


async def test_anam_zero_retry_after_is_bounded() -> None:
    delays: list[float] = []

    async def sleep(delay: float) -> None:
        delays.append(delay)

    with respx.mock:
        route = respx.post("https://api.anam.ai/v1/sessions/a1/stop").mock(
            side_effect=[
                *(httpx.Response(503, headers={"Retry-After": "0"}) for _ in range(100)),
                httpx.Response(200),
            ]
        )
        async with httpx.AsyncClient() as http:
            with pytest.raises(httpx.HTTPStatusError, match="503"):
                await AnamAdapter("key", "", http, sleep=sleep).stop("a1")
        assert 1 < route.call_count < 100
        assert delays and min(delays) > 0


@pytest.mark.parametrize(
    "provider,payload",
    [
        ("anam", {"data": [{"id": "a1"}]}),
        ("anam", {"data": [{"id": "a1"}], "meta": {"next": 2}}),
        ("tavus", {"unexpected": []}),
        ("tavus", {"data": [{"conversation_id": "c1"}]}),
        ("tavus", {"data": [{"conversation_id": "c1"}], "total_count": 2}),
    ],
)
async def test_incomplete_provider_listing_is_reported(provider: str, payload: dict) -> None:
    with respx.mock:
        respx.get(
            "https://api.anam.ai/v1/sessions"
            if provider == "anam"
            else "https://tavusapi.com/v2/conversations"
        ).respond(json=payload)
        async with httpx.AsyncClient() as http:
            adapter = (
                AnamAdapter("key", "", http)
                if provider == "anam"
                else TavusAdapter("key", "", "", "https://host", client=http)
            )
            with pytest.raises(ValueError, match="listing"):
                await adapter.list_active(max_pages=1)


async def test_heartbeat_sweep_does_not_wait_for_provider_discovery(monkeypatch) -> None:
    app, server, anam, _, _, _ = fixture()
    discovered = asyncio.Event()

    async def listing():
        discovered.set()
        await asyncio.Future()

    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await http.post(f"/persona/sessions/{sid}/end")
        server._last_discovery = None
        monkeypatch.setattr(anam, "list_active", listing)
        task = asyncio.create_task(server._sweep_heartbeats())
        blocked = asyncio.create_task(discovered.wait())
        try:
            done, _ = await asyncio.wait({task, blocked}, return_when=asyncio.FIRST_COMPLETED)
            assert task in done
            await task
        finally:
            task.cancel()
            blocked.cancel()
            await asyncio.gather(task, blocked, return_exceptions=True)


async def test_brain_queued_before_end_never_starts() -> None:
    app, server, _, _, _, _ = fixture()
    calls: list[str] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        calls.append(ctx.session_id)
        yield "Too late"

    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        resp = await handle_brain(
            request_for(json.dumps(brain_body(sid)).encode()),
            server.store,
            brain,
            runs=server._runs,
        )
        assert isinstance(resp, StreamingResponse)
        assert (await http.post(f"/persona/sessions/{sid}/end")).status_code == 200
        assert "Too late" not in "".join([str(chunk) async for chunk in resp.body_iterator])
        session = await server.store.get(sid)
        assert session and not any(turn.role == "assistant" for turn in session.history)
        assert not calls


async def test_ptt_commit_does_not_follow_failover() -> None:
    app, _, _, _, calls, _ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        path = f"/persona/sessions/{sid}"
        await http.post(f"{path}/turn", json={"action": "mode", "mode": "push_to_talk"})
        await http.post(
            f"{path}/turn",
            json={
                "action": "commit",
                "turn_id": "t1",
                "text_sha256": ptt_text_hash("hello"),
            },
        )
        assert (
            await http.post(
                f"{path}/failover",
                json={
                    "from_provider": "anam",
                    "reason": "stall",
                },
            )
        ).status_code == 200
        await http.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
        assert not calls


async def test_client_transcripts_cannot_evict_brain_history() -> None:
    app, _, _, _, calls, _ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        await http.post(BRAIN, json=brain_body(sid, "remember me"), headers=BRAIN_AUTH)
        entry = {"role": "user", "text": "untrusted", "provider": "anam"}
        for _ in range(10):
            assert (
                await http.post(
                    f"/persona/sessions/{sid}/transcript",
                    json={
                        "turns": [entry] * 50,
                    },
                )
            ).status_code == 200
        await http.post(BRAIN, json=brain_body(sid, "next"), headers=BRAIN_AUTH)
        assert calls[-1].messages == [
            {"role": "user", "content": "remember me"},
            {"role": "assistant", "content": "Hello world"},
            {"role": "user", "content": "next"},
        ]


async def test_new_hands_free_turn_discards_an_older_late_answer(monkeypatch) -> None:
    app, server, _, _, _, _ = fixture()
    started, finish = asyncio.Event(), asyncio.Event()

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        if ctx.messages[-1]["content"] == "old":
            started.set()
            try:
                await finish.wait()
            except asyncio.CancelledError:
                await finish.wait()
            yield "Old answer"
        else:
            yield "New answer"

    monkeypatch.setattr(server, "_brain", brain)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        old = asyncio.create_task(http.post(BRAIN, json=brain_body(sid, "old"), headers=BRAIN_AUTH))
        try:
            await started.wait()
            new = await http.post(BRAIN, json=brain_body(sid, "new"), headers=BRAIN_AUTH)
            assert "New answer" in new.text
        finally:
            finish.set()
            await old
        session = await server.store.get(sid)
        assert session
        assert [t.text for t in session.history if t.role == "assistant"] == ["New answer"]


async def test_new_hands_free_turn_keeps_what_the_avatar_already_said(monkeypatch) -> None:
    app, server, _, _, _, _ = fixture()
    speaking = asyncio.Event()

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        if ctx.messages[-1]["content"] == "old":
            yield "Half an answer"
            speaking.set()
            await asyncio.Event().wait()
        else:
            yield "New answer"

    monkeypatch.setattr(server, "_brain", brain)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        old = asyncio.create_task(http.post(BRAIN, json=brain_body(sid, "old"), headers=BRAIN_AUTH))
        await speaking.wait()
        await http.post(BRAIN, json=brain_body(sid, "new"), headers=BRAIN_AUTH)
        await old
        session = await server.store.get(sid)
        assert session
        assert [(t.text, t.interrupted) for t in session.history] == [
            ("old", False),
            ("Half an answer", True),
            ("new", False),
            ("New answer", False),
        ]


async def test_ptt_commit_survives_a_store_without_the_attempt_key() -> None:
    app, server, _, _, _, _ = fixture()
    async with client(app) as http:
        grant = await create(http)
        sid = str(grant["session_id"])
        session = await server.store.get(sid)
        assert session
        digest = ptt_text_hash("hello")
        session.ptt_commits = [PendingCommit("t1", digest, utcnow() + timedelta(seconds=30))]
        assert await server._consume_commit(sid, digest) == "t1"


@pytest.mark.parametrize("route", ["sessions", "end", "turn", "transcript", "brain"])
async def test_request_byte_limits_cover_chunked_bodies(route: str) -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as http:
        sid = (await create(http))["session_id"]
        path = BRAIN if route == "brain" else "/persona/sessions"
        if route not in ("sessions", "brain"):
            path += f"/{sid}/{route}"

        async def chunks() -> AsyncIterator[bytes]:
            for _ in range(80):
                yield b" " * 65536
            yield b"{}"

        resp = await http.post(
            path,
            content=chunks(),
            headers={
                "Authorization": "Bearer invalid",
                "Content-Type": "application/json",
            },
        )
        assert (
            resp.status_code in (401, 413) if route in ("end", "brain") else resp.status_code == 413
        )
        if route in ("end", "brain"):
            authorized = await http.post(
                path,
                content=chunks(),
                headers=(BRAIN_AUTH if route == "brain" else {"Authorization": ""}),
            )
            assert authorized.status_code == 413


async def test_caller_controlled_log_fields_do_not_disclose_capabilities(caplog) -> None:
    app, _, _, _, _, _ = fixture()
    caplog.set_level(logging.DEBUG, logger="ixylor_persona")
    async with client(app) as http:
        grant = await create(http)
        sid, token = grant["session_id"], grant["client_token"]
        path = f"/persona/sessions/{sid}"
        await http.post(f"{path}/turn", json={"action": "mode", "mode": "push_to_talk"})
        await http.post(
            f"{path}/turn",
            json={
                "action": "commit",
                "turn_id": token,
                "text_sha256": ptt_text_hash("hello"),
            },
        )
        await http.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
        assert (
            await http.post(
                f"{path}/failover",
                json={
                    "from_provider": "anam",
                    "reason": token,
                },
            )
        ).status_code == 200
        assert not any(str(token) in repr(record.__dict__) for record in caplog.records)


async def test_get_session_serializes_only_public_attempt_fields() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as http:
        sid = (await create(http))["session_id"]
        response = await http.get(f"/persona/sessions/{sid}")
        assert set(response.json()["attempts"][0]) == {
            "provider",
            "provider_session_id",
            "started_at",
            "ended_at",
            "end_reason",
        }


async def test_webhook_retries_when_conversation_is_not_bound() -> None:
    app, _, _, _, _, _ = fixture(anam_fail=True)
    raw, headers = signed(
        {
            "conversation_id": "c1",
            "event_type": "application.transcription_ready",
            "timestamp": "2026-12-01T12:00:00Z",
            "properties": {"transcript": [{"role": "user", "content": "delivered"}]},
        }
    )
    async with client(app) as http:
        early = await http.post(WEBHOOK, content=raw, headers=headers)
        assert early.status_code == 503
        sid = (await create(http))["session_id"]
        assert (await http.post(WEBHOOK, content=raw, headers=headers)).status_code == 200
        assert "delivered" in (await http.get(f"/persona/sessions/{sid}")).text


async def test_webhook_retry_resumes_after_partial_write(monkeypatch) -> None:
    app, server, _, _, _, _ = fixture(anam_fail=True)
    append = server.store.append_turn
    reached_second, fail_write = asyncio.Event(), asyncio.Event()

    async def fail_once(sid, turn):
        if turn.text == "second" and not reached_second.is_set():
            reached_second.set()
            await fail_write.wait()
            raise RuntimeError("store temporarily unavailable")
        await append(sid, turn)

    monkeypatch.setattr(server.store, "append_turn", fail_once)
    raw, headers = signed(
        {
            "conversation_id": "c1",
            "event_type": "application.transcription_ready",
            "timestamp": "2026-12-01T12:00:00Z",
            "properties": {
                "transcript": [
                    {"role": "user", "content": "first"},
                    {"role": "assistant", "content": "second"},
                ]
            },
        }
    )
    async with client(app, raise_errors=False) as http:
        sid = str((await create(http))["session_id"])
        original = asyncio.create_task(http.post(WEBHOOK, content=raw, headers=headers))
        try:
            await reached_second.wait()
            assert (await http.post(WEBHOOK, content=raw, headers=headers)).status_code == 503
        finally:
            fail_write.set()
            assert (await original).status_code == 500
        assert (await http.post(WEBHOOK, content=raw, headers=headers)).status_code == 200
        session = await server.store.get(sid)
        assert session and [t.text for t in session.history] == ["first", "second"]


async def test_provider_discovery_has_a_total_listing_deadline(monkeypatch, caplog) -> None:
    app, server, anam, _, _, _ = fixture()
    cancelled = asyncio.Event()

    async def listing():
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    async with client(app):
        monkeypatch.setattr(anam, "list_active", listing)
        monkeypatch.setattr("ixylor_persona.server._LISTING_TIMEOUT_SECONDS", 0)
        await server.sweep()
        assert cancelled.is_set()
        assert any(
            r.msg == "sweeper.list.failed"
            and r.provider == "anam"
            and r.error_class == "TimeoutError"
            for r in caplog.records
        )


async def test_stop_retry_logs_the_attempt_actually_stopped(caplog) -> None:
    app, server, _, _, _, _ = fixture()
    caplog.set_level(logging.INFO, logger="ixylor_persona")
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        path = f"/persona/sessions/{sid}"
        await http.post(f"{path}/failover", json={"from_provider": "anam", "reason": "stall"})
        await http.post(
            f"{path}/provider-session",
            json={
                "provider": "anam",
                "provider_session_id": "12345678-1234-4234-8234-123456789012",
            },
        )
        events = [record for record in caplog.records if record.msg == "provider.stop.ok"]
        assert len(events) == 1 and events[0].attempt == 1
        assert await server.store.get(sid)


async def test_terminal_failover_emits_ended_only_once(monkeypatch) -> None:
    app, server, _, tavus, _, events = fixture()

    async def ambiguous_start(*args):
        raise AmbiguousStartError("response lost", "c1")

    async def no_stop(identifier: str) -> None:
        raise RuntimeError("stop unavailable")

    monkeypatch.setattr(tavus, "start", ambiguous_start)
    monkeypatch.setattr(tavus, "stop", no_stop)
    async with client(app) as http:
        sid = (await create(http))["session_id"]
        path = f"/persona/sessions/{sid}"
        response = await http.post(
            f"{path}/failover",
            json={
                "from_provider": "anam",
                "reason": "stall",
            },
        )
        assert response.status_code == 502
        assert (await http.get(path)).json()["status"] == "ended"
        await http.post(f"{path}/end")
        await server._hooks.idle()
        assert events.count("ended") == 1


async def test_circuit_allows_one_half_open_trial_and_correlates_events(caplog) -> None:
    now = 0.0
    trial, finish = asyncio.Event(), asyncio.Event()
    caplog.set_level(logging.INFO, logger="ixylor_persona.brains")

    async def primary(ctx: BrainContext) -> AsyncIterator[str]:
        if ctx.session_id == "first":
            raise LLMError("error")
        trial.set()
        if ctx.session_id == "trial":
            await finish.wait()
        yield "primary"

    async def backup(ctx: BrainContext) -> AsyncIterator[str]:
        yield "backup"

    chain = FallbackBrain(
        {"primary": primary, "backup": backup},
        ["primary", "backup"],
        clock=lambda: now,
        breaker_threshold=1,
        breaker_cooldown_seconds=1,
    )
    assert await answer(chain, context("first")) == ["backup"]
    now += 2
    active = asyncio.create_task(answer(chain, context("trial")))
    try:
        await trial.wait()
        assert await answer(chain, context("concurrent")) == ["backup"]
    finally:
        finish.set()
        await active
    circuit = [r for r in caplog.records if r.msg.startswith("brain.llm.circuit_")]
    assert [r.session_id for r in circuit] == ["first", "trial"]
    assert all(r.generation_id == "gen" for r in circuit)


def test_error_schema_publishes_both_actual_envelopes() -> None:
    schema = SCHEMAS["error-body"]
    branches = schema["anyOf"]
    definitions = schema["$defs"]
    assert {
        tuple(definitions[branch["$ref"].split("/")[-1]]["required"]) for branch in branches
    } == {("error",), ("detail",)}


def test_camera_preference_and_effective_camera_are_separate() -> None:
    persona = context().persona
    persona.failover.order = ["anam"]
    persona.input.camera = "optional"
    assert persona.camera == "optional"
    assert persona.effective_camera == "off"


def test_yaml_unquoted_camera_off_loads(tmp_path: Path) -> None:
    path = tmp_path / "example.yaml"
    path.write_text(
        "name: test\nprompt: Hello\ninput:\n  camera: off\n"
        "failover:\n  order: [anam]\nproviders:\n  anam:\n    avatar_id: avatar\n    voice_id: voice\n",
        encoding="utf-8",
    )
    assert load_personas(path)[0].camera == "off"


async def test_missing_user_id_with_per_user_limit_warns_once(caplog) -> None:
    app, server, _, _, _, _ = fixture()
    server._max_sessions_per_user = 1

    async def authorize(request):
        return {"user_id": 123}

    server._authorize = authorize
    async with client(app) as http:
        await create(http)
        await create(http)
    events = [r for r in caplog.records if getattr(r, "event", "") == "security.user_id_missing"]
    assert len(events) == 1


async def test_startup_warns_for_shared_prompt_in_mixed_hosted_anam(caplog) -> None:
    app, server, _, _, _, _ = fixture()
    anam = server.personas["coach"].providers.anam
    assert anam is not None
    anam.brain = "provider"
    anam.llm_id = "llm"
    async with client(app):
        pass
    events = [r for r in caplog.records if getattr(r, "event", "") == "security.hosted_anam_prompt"]
    assert len(events) == 1
    assert server.personas["coach"].prompt not in events[0].getMessage()


@pytest.mark.parametrize("when", ["after_switch", "after_end", "never"])
async def test_token_only_anam_accounts_for_late_and_absent_registration(when: str) -> None:
    app, server, _, _, _, _ = fixture()
    anam = FakeProviderAdapter("anam", token_only=True)
    server._adapters["anam"] = anam
    server._max_concurrent_sessions = 2 if when == "after_switch" else 1
    async with client(app) as http:
        grant = await create(http)
        sid = str(grant["session_id"])
        path = f"/persona/sessions/{sid}"
        assert not anam.started
        if when != "after_switch":
            assert (
                await http.post(
                    f"{path}/failover",
                    json={
                        "from_provider": "anam",
                        "reason": "stall",
                    },
                )
            ).status_code == 429
            assert (await http.post(f"{path}/end")).json()["stop"] == "pending"
        else:
            assert (
                await http.post(
                    f"{path}/failover",
                    json={
                        "from_provider": "anam",
                        "reason": "stall",
                    },
                )
            ).status_code == 200
        session = await server.store.get(sid)
        assert session and session.attempts[0].stop_state == "pending"
        if when == "never":
            assert (
                await http.post("/persona/sessions", json={"persona": "coach"})
            ).status_code == 429
            server._clock = lambda: session.created_at + timedelta(hours=2)
            await server.sweep()
            assert session.attempts[0].stop_state == "abandoned"
        else:
            identifier = anam.open_anam_session(grant["credentials"]["session_token"])
            assert (
                await http.post(
                    f"{path}/provider-session",
                    json={
                        "provider": "anam",
                        "provider_session_id": identifier,
                    },
                )
            ).status_code == 200
            assert identifier in anam.stopped
            assert session.attempts[0].stop_state == "confirmed"


@pytest.mark.parametrize("mode", ["hands_free", "push_to_talk"])
async def test_on_transcript_gets_the_user_turn_of_an_interrupted_answer(
    mode: str, monkeypatch
) -> None:
    app, server, _, _, _, _ = fixture()
    heard: list[tuple[str, str]] = []
    speaking = asyncio.Event()

    async def on_transcript(_sid: str, turn: TranscriptTurn) -> None:
        heard.append((turn.role, turn.text))

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        if ctx.messages[-1]["content"] == "first":
            yield "Half"
            speaking.set()
            await asyncio.Event().wait()
        yield "Whole"

    monkeypatch.setattr(server, "_brain", brain)
    monkeypatch.setattr(server, "_on_transcript", on_transcript)
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        session = await server.store.get(sid)
        assert session
        session.input_mode = mode  # type: ignore[assignment]

        async def say(text: str) -> httpx.Response:
            session.ptt_commits.append(
                PendingCommit(text, ptt_text_hash(text), utcnow() + timedelta(seconds=30))
            )
            return await http.post(BRAIN, json=brain_body(sid, text), headers=BRAIN_AUTH)

        first = asyncio.create_task(say("first"))
        await speaking.wait()
        await say("second")
        await first
        await server._hooks.idle()
        assert heard == [("user", "first"), ("user", "second"), ("assistant", "Whole")]


async def test_on_transcript_gets_the_user_turn_of_an_answer_that_never_started() -> None:
    heard: list[str] = []

    async def on_transcript(_sid: str, turn: TranscriptTurn) -> None:
        heard.append(turn.text)

    async def brain(_ctx: BrainContext) -> AsyncIterator[str]:
        yield "never"

    app, server, _, _, _, _ = fixture()
    async with client(app) as http:
        sid = str((await create(http))["session_id"])
        hooks = _HookDispatcher()
        runs = BrainRuns()
        response = await handle_brain(
            request_for(json.dumps(brain_body(sid, "asked just before the end")).encode()),
            server.store,
            brain,
            on_transcript=on_transcript,
            runs=runs,
            hooks=hooks,
        )
        assert isinstance(response, StreamingResponse)
        await runs.cancel_session(sid)
        await runs.cancel_session(sid)
        await hooks.idle()
    assert heard == ["asked just before the end"]
