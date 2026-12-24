"""Focused regression tests for server routes and provider boundaries."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import hmac
import json
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
import respx
from fastapi import FastAPI, Request
from starlette.responses import StreamingResponse
from test_server import FakeAdapter, brain_body, client, create, fixture

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona.brain import handle_brain
from ixylor_persona.config import Persona, load_personas
from ixylor_persona.models import Session
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.tavus import TavusAdapter
from ixylor_persona.store import InMemoryStore

FIXTURES = Path(__file__).parent / "personas"
HEADERS = {"Authorization": "Bearer secret"}
URL = "/persona/brain/chat/completions"


class _OwnedAnam(AnamAdapter):
    """Real Anam adapter whose ownership check is stubbed (tested in test_blockers/test_ownership)."""

    latest_key: str | None = None

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        self.latest_key = session.attempt_key()
        return await super().start(session, persona)

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        return True

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        return self.latest_key


class CopyingStore(InMemoryStore):
    """Store whose reads return detached session copies."""

    async def get(self, session_id: str) -> Session | None:
        session = await super().get(session_id)
        return copy.deepcopy(session)


def signed(event: dict[str, object]) -> tuple[bytes, dict[str, str]]:
    """Encode and sign one Tavus callback."""
    raw = json.dumps(event).encode()
    signature = hmac.new(b"callback", raw, hashlib.sha256).hexdigest()
    return raw, {"X-Tavus-Signature": signature}


@pytest.mark.asyncio
async def test_copying_store_brain_context_includes_new_user_turn() -> None:
    app, server, _, _, seen, _ = fixture()
    server.store = CopyingStore()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(URL, json=brain_body(sid), headers=HEADERS)
    assert seen[0].messages == [{"role": "user", "content": "Hi"}]


@pytest.mark.asyncio
async def test_anam_transcript_accepts_documented_fields() -> None:
    with respx.mock:
        respx.get("https://api.anam.ai/v1/sessions/a/transcript").mock(
            return_value=httpx.Response(
                200,
                json={
                    "messages": [{"role": "persona", "message": "hello", "wasInterrupted": True}]
                },
            )
        )
        turns = await _OwnedAnam("key", "llm").fetch_transcript("a")
    assert turns and turns[0].text == "hello" and turns[0].interrupted


@pytest.mark.asyncio
async def test_anam_transcript_accepts_legacy_fields() -> None:
    with respx.mock:
        respx.get("https://api.anam.ai/v1/sessions/a/transcript").mock(
            return_value=httpx.Response(
                200, json={"messages": [{"role": "user", "content": "hello", "interrupted": False}]}
            )
        )
        turns = await _OwnedAnam("key", "llm").fetch_transcript("a")
    assert turns and turns[0].text == "hello" and not turns[0].interrupted


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["end", "failover"])
async def test_stopped_anam_attempt_fetches_transcript_in_background(action: str) -> None:
    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        yield "ok"

    with respx.mock:
        for resource in ("avatars/a1", "voices/v1"):
            respx.get(f"https://api.anam.ai/v1/{resource}").respond(json={})
        respx.get("https://api.anam.ai/v1/llms/llm").respond(
            json={"urls": [{"url": "https://host/persona/brain"}]}
        )
        respx.post("https://api.anam.ai/v1/auth/session-token").mock(
            return_value=httpx.Response(200, json={"sessionToken": "tok"})
        )
        respx.post(
            "https://api.anam.ai/v1/sessions/3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19/stop"
        ).mock(return_value=httpx.Response(200))
        fetched = respx.get(
            "https://api.anam.ai/v1/sessions/3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19/transcript"
        ).mock(
            return_value=httpx.Response(
                200,
                json={
                    "messages": [
                        {"role": "user", "message": "provider words", "wasInterrupted": False}
                    ]
                },
            )
        )
        server = PersonaServer(
            personas=FIXTURES,
            brain=brain,
            public_base_url="https://host",
            brain_secret="secret",
            adapters={"anam": _OwnedAnam("key", "llm"), "tavus": FakeAdapter("tavus")},
        )
        app = FastAPI(lifespan=server.lifespan)
        app.include_router(server.router, prefix="/persona")
        async with client(app) as c:
            sid = (await create(c))["session_id"]
            await c.post(
                f"/persona/sessions/{sid}/provider-session",
                json={
                    "provider": "anam",
                    "provider_session_id": "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19",
                },
            )
            if action == "end":
                await c.post(f"/persona/sessions/{sid}/end")
            else:
                await c.post(
                    f"/persona/sessions/{sid}/failover",
                    json={"from_provider": "anam", "reason": "stall"},
                )
            await asyncio.gather(*server._background_tasks)
        session = await server.store.get(sid)
        assert fetched.call_count == 1
        assert session and session.history[-1].source == "provider"


def test_anam_voice_detection_has_180_second_default() -> None:
    persona = load_personas(FIXTURES)[0]
    assert persona.providers.anam is not None
    persona.providers.anam.voice_detection = None
    session = Session("ps_" + "a" * 26, persona, "anam")
    body = _OwnedAnam("key", "llm").token_body(session, persona)
    assert body["personaConfig"]["voiceDetectionOptions"]["silenceBeforeSessionEndSeconds"] == 180  # type: ignore[index]


@pytest.mark.asyncio
async def test_webhook_invalid_json_returns_400() -> None:
    app, _, _, _, _, _ = fixture()
    raw = b"{invalid"
    signature = hmac.new(b"callback", raw, hashlib.sha256).hexdigest()
    async with client(app) as c:
        response = await c.post(
            "/persona/webhooks/tavus", content=raw, headers={"X-Tavus-Signature": signature}
        )
    assert response.status_code == 400


@pytest.mark.asyncio
async def test_webhook_dedupe_evicts_oldest_key() -> None:
    app, server, _, _, _, _ = fixture()
    for index in range(10_000):
        server._seen_webhooks[str(index)] = None
    raw, headers = signed({"conversation_id": "c", "event_type": "noop", "timestamp": "new"})
    async with client(app) as c:
        await c.post("/persona/webhooks/tavus", content=raw, headers=headers)
    assert len(server._seen_webhooks) == 10_000 and "0" not in server._seen_webhooks


@pytest.mark.asyncio
async def test_authorize_result_is_separate_from_metadata() -> None:
    app, server, _, _, seen, _ = fixture()

    async def authorize(request: Request) -> dict[str, object]:
        return {"user_id": "u1"}

    server._authorize = authorize
    server.personas["coach"].metadata["role"] = "coach"
    async with client(app) as c:
        result = await c.post(
            "/persona/sessions",
            json={"persona": "coach", "metadata": {"role": "admin", "auth": "fake", "extra": 1}},
        )
        sid = result.json()["session_id"]
        await c.post(URL, json=brain_body(sid), headers=HEADERS)
        await c.post(
            f"/persona/sessions/{sid}/end",
            headers={"Authorization": f"Bearer {result.json()['client_token']}"},
        )
    assert seen[0].metadata == {"role": "coach", "extra": 1}
    assert seen[0].auth == {"user_id": "u1"}
    with pytest.raises(TypeError):
        seen[0].auth["user_id"] = "u2"


@pytest.mark.asyncio
async def test_grant_contains_ptt_provider_tuning() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        grant = await create(c)
    assert grant["client_config"]["ptt"] == {
        "anam": {
            "push_to_talk": {
                "endOfSpeechSensitivity": 0.5,
                "silenceBeforeAutoEndTurnSeconds": 0.8,
                "silenceBeforeSkipTurnSeconds": 0,
            },
            "hands_free": {
                "endOfSpeechSensitivity": 0.5,
                "silenceBeforeAutoEndTurnSeconds": 5,
                "silenceBeforeSkipTurnSeconds": 15,
            },
        },
        "tavus": {"participant_pause_sensitivity": "high"},
    }


def test_ptt_tuning_uses_defaults_and_only_ordered_providers() -> None:
    persona = load_personas(FIXTURES)[0]
    assert persona.providers.anam is not None
    persona.providers.anam.voice_detection = None
    persona.failover.order = ["anam"]
    assert PersonaServer._ptt_config(persona) == {
        "anam": {
            "push_to_talk": {
                "endOfSpeechSensitivity": 0.7,
                "silenceBeforeAutoEndTurnSeconds": 0.8,
                "silenceBeforeSkipTurnSeconds": 0,
            },
            "hands_free": {
                "silenceBeforeAutoEndTurnSeconds": 5,
                "silenceBeforeSkipTurnSeconds": 15,
            },
        }
    }


@pytest.mark.asyncio
async def test_slow_brain_emits_keepalive_then_finishes() -> None:
    persona = load_personas(FIXTURES)[0]
    sid = "ps_" + "a" * 26
    store = InMemoryStore()
    await store.create(Session(sid, persona, "anam"))

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        await asyncio.sleep(0.03)
        yield "done"

    raw = json.dumps(brain_body(sid)).encode()
    sent = False

    async def receive() -> dict[str, object]:
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": raw, "more_body": False}
        return {"type": "http.request", "body": b"", "more_body": False}

    request = Request({"type": "http", "method": "POST", "path": "/", "headers": []}, receive)
    response = await handle_brain(request, store, brain, keepalive_seconds=0.005)
    assert isinstance(response, StreamingResponse)
    chunks = [part async for part in response.body_iterator]
    assert ": keepalive\n\n" in chunks
    assert chunks[-1] == "data: [DONE]\n\n"


@pytest.mark.asyncio
async def test_server_keepalive_interval_reaches_brain_route() -> None:
    async def slow_brain(ctx: BrainContext) -> AsyncIterator[str]:
        await asyncio.sleep(0.03)
        yield "done"

    server = PersonaServer(
        personas=FIXTURES,
        brain=slow_brain,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={"anam": FakeAdapter("anam"), "tavus": FakeAdapter("tavus")},
        brain_keepalive_seconds=0.005,
    )
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(URL, json=brain_body(sid), headers=HEADERS)
    assert ": keepalive\n\n" in result.text
    assert result.text.endswith("data: [DONE]\n\n")


@pytest.mark.asyncio
async def test_missing_bearer_returns_401() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(URL, json=brain_body(sid))
    assert result.status_code == 401


@pytest.mark.asyncio
async def test_wrong_bearer_returns_401() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(URL, json=brain_body(sid), headers={"Authorization": "Bearer wrong"})
    assert result.status_code == 401


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    ["/brain/v1/chat/completions", "/brain/chat/completions", "/brain/v1/v1/chat/completions"],
)
async def test_brain_route_alias(path: str) -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post("/persona" + path, json=brain_body(sid), headers=HEADERS)
    assert result.status_code == 200


@pytest.mark.asyncio
async def test_sse_chunk_sequence() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(URL, json=brain_body(sid), headers=HEADERS)
    chunks = [item for item in result.text.split("\n\n") if item]
    assert [json.loads(item[6:])["choices"][0] for item in chunks[:-1]] == [
        {"index": 0, "delta": {"role": "assistant"}, "finish_reason": None},
        {"index": 0, "delta": {"content": "Hello"}, "finish_reason": None},
        {"index": 0, "delta": {"content": " world"}, "finish_reason": None},
        {"index": 0, "delta": {}, "finish_reason": "stop"},
    ]
    assert chunks[-1] == "data: [DONE]"


@pytest.mark.asyncio
async def test_missing_marker_does_not_call_brain() -> None:
    app, _, _, _, seen, _ = fixture()
    async with client(app) as c:
        result = await c.post(
            URL,
            json={"messages": [{"role": "user", "content": "hi"}], "stream": True},
            headers=HEADERS,
        )
    assert result.status_code == 404 and not seen


@pytest.mark.asyncio
async def test_unknown_session_marker_returns_404() -> None:
    app, _, _, _, seen, _ = fixture()
    async with client(app) as c:
        result = await c.post(URL, json=brain_body("ps_" + "f" * 26), headers=HEADERS)
    assert result.status_code == 404 and not seen


@pytest.mark.asyncio
async def test_perception_tags_are_removed_on_tavus() -> None:
    app, _, _, _, seen, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        # Only Tavus adds perception blocks: the live attempt must be a Tavus one.
        await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "anam", "reason": "stall"}
        )
        await c.post(
            URL,
            json=brain_body(
                sid, "<user_emotions>sad</user_emotions><camera_timeline>x</camera_timeline> hello"
            ),
            headers=HEADERS,
        )
    assert seen[0].messages[-1]["content"] == "hello"


@pytest.mark.asyncio
async def test_provider_marker_and_placeholder_do_not_reach_brain() -> None:
    app, _, _, _, seen, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(URL, json=brain_body(sid), headers=HEADERS)
    assert all(
        "psdk" not in m["content"] and "voice avatar" not in m["content"] for m in seen[0].messages
    )


@pytest.mark.asyncio
async def test_brain_exception_finishes_sse_and_emits_error_event() -> None:
    app, _, _, _, _, events = fixture(brain_fail=True)
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(URL, json=brain_body(sid), headers=HEADERS)
        assert result.text.endswith('"finish_reason": "stop"}]}\n\ndata: [DONE]\n\n')
        assert events[-1] == "error"


@pytest.mark.asyncio
async def test_retry_within_two_seconds_does_not_store_duplicate_user_turn() -> None:
    app, server, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(URL, json=brain_body(sid), headers=HEADERS)
        await c.post(URL, json=brain_body(sid), headers=HEADERS)
    session = await server.store.get(sid)
    assert session and len([t for t in session.history if t.role == "user"]) == 1


@pytest.mark.asyncio
async def test_nonstream_returns_completion_object() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(URL, json=brain_body(sid, stream=False), headers=HEADERS)
    assert result.json()["object"] == "chat.completion"
    assert result.json()["choices"][0]["message"]["content"] == "Hello world"


@pytest.mark.asyncio
async def test_unknown_persona_returns_404() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        result = await c.post("/persona/sessions", json={"persona": "missing"})
    assert result.status_code == 404


@pytest.mark.asyncio
async def test_anam_429_falls_back_to_tavus() -> None:
    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        yield "ok"

    with respx.mock:
        for resource in ("avatars/a1", "voices/v1"):
            respx.get(f"https://api.anam.ai/v1/{resource}").respond(json={})
        respx.get("https://api.anam.ai/v1/llms/llm").respond(
            json={"urls": [{"url": "https://host/persona/brain"}]}
        )
        respx.post("https://api.anam.ai/v1/auth/session-token").mock(
            return_value=httpx.Response(429)
        )
        server = PersonaServer(
            personas=FIXTURES,
            brain=brain,
            public_base_url="https://host",
            brain_secret="secret",
            adapters={"anam": _OwnedAnam("key", "llm"), "tavus": FakeAdapter("tavus")},
        )
        app = FastAPI(lifespan=server.lifespan)
        app.include_router(server.router, prefix="/persona")
        async with client(app) as c:
            result = await c.post("/persona/sessions", json={"persona": "coach"})
    assert result.status_code == 200 and result.json()["provider"] == "tavus"


@pytest.mark.asyncio
async def test_all_provider_failures_return_502_details() -> None:
    app, _, _, _, _, _ = fixture(anam_fail=True, tavus_fail=True)
    async with client(app) as c:
        result = await c.post("/persona/sessions", json={"persona": "coach"})
    assert result.status_code == 502
    assert len(result.json()["detail"]["details"]) == 2


@pytest.mark.asyncio
async def test_failover_returns_next_provider_and_stops_old() -> None:
    app, _, anam, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(
            f"/persona/sessions/{sid}/provider-session",
            json={
                "provider": "anam",
                "provider_session_id": "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19",
            },
        )
        result = await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "anam", "reason": "stall"}
        )
    assert result.json()["provider"] == "tavus"
    assert anam.stopped == ["3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19"]


@pytest.mark.asyncio
async def test_failover_repeat_returns_same_grant_and_stops_once() -> None:
    app, _, anam, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(
            f"/persona/sessions/{sid}/provider-session",
            json={
                "provider": "anam",
                "provider_session_id": "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19",
            },
        )
        payload = {"from_provider": "anam", "reason": "stall"}
        first = await c.post(f"/persona/sessions/{sid}/failover", json=payload)
        repeat = await c.post(f"/persona/sessions/{sid}/failover", json=payload)
    assert repeat.json() == first.json() and anam.stopped == [
        "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19"
    ]


@pytest.mark.asyncio
async def test_manual_failover_target() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "anam", "reason": "manual", "target": "tavus"},
        )
    assert result.status_code == 200 and result.json()["provider"] == "tavus"


@pytest.mark.asyncio
async def test_failover_target_outside_remaining_returns_409() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "anam", "reason": "manual", "target": "anam"},
        )
    assert result.status_code == 409


@pytest.mark.asyncio
async def test_failover_with_no_provider_left_returns_409() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "anam", "reason": "stall"}
        )
        result = await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "tavus", "reason": "stall"}
        )
    assert result.status_code == 409


@pytest.mark.asyncio
async def test_failover_on_ended_session_returns_410() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(f"/persona/sessions/{sid}/end")
        result = await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "anam", "reason": "stall"}
        )
    assert result.status_code == 410


@pytest.mark.asyncio
async def test_provider_session_mismatch_returns_409() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        result = await c.post(
            f"/persona/sessions/{sid}/provider-session",
            json={"provider": "tavus", "provider_session_id": "c1"},
        )
    assert result.status_code == 409


@pytest.mark.asyncio
async def test_end_is_idempotent_and_fires_event_once() -> None:
    app, server, anam, _, _, events = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(
            f"/persona/sessions/{sid}/provider-session",
            json={
                "provider": "anam",
                "provider_session_id": "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19",
            },
        )
        await c.post(f"/persona/sessions/{sid}/end")
        result = await c.post(f"/persona/sessions/{sid}/end")
    await server._hooks.idle()
    assert result.status_code == 200 and anam.stopped == ["3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19"]
    assert events.count("ended") == 1


@pytest.mark.asyncio
async def test_ended_session_brain_returns_410() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(f"/persona/sessions/{sid}/end")
        result = await c.post(URL, json=brain_body(sid), headers=HEADERS)
    assert result.status_code == 410


@pytest.mark.asyncio
async def test_valid_webhook_signature_accepted() -> None:
    app, _, _, _, _, _ = fixture()
    raw, headers = signed({"conversation_id": "c1", "event_type": "noop", "timestamp": "one"})
    async with client(app) as c:
        result = await c.post("/persona/webhooks/tavus", content=raw, headers=headers)
    assert result.status_code == 200


@pytest.mark.asyncio
async def test_invalid_webhook_signature_returns_401() -> None:
    app, _, _, _, _, _ = fixture()
    async with client(app) as c:
        result = await c.post(
            "/persona/webhooks/tavus", content=b"{}", headers={"X-Tavus-Signature": "bad"}
        )
    assert result.status_code == 401


@pytest.mark.asyncio
async def test_duplicate_webhook_transcript_is_ignored() -> None:
    app, server, _, _, _, _ = fixture(anam_fail=True)
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        raw, headers = signed(
            {
                "conversation_id": "c1",
                "event_type": "application.transcription_ready",
                "timestamp": "one",
                "properties": {"transcript": [{"role": "user", "content": "hello"}]},
            }
        )
        await c.post("/persona/webhooks/tavus", content=raw, headers=headers)
        await c.post("/persona/webhooks/tavus", content=raw, headers=headers)
    session = await server.store.get(sid)
    assert session and len(session.history) == 1


@pytest.mark.asyncio
async def test_shutdown_webhook_marks_attempt_ended() -> None:
    app, server, _, _, _, _ = fixture(anam_fail=True)
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        raw, headers = signed(
            {
                "conversation_id": "c1",
                "event_type": "system.shutdown",
                "timestamp": "one",
                "properties": {"shutdown_reason": "ended"},
            }
        )
        await c.post("/persona/webhooks/tavus", content=raw, headers=headers)
    session = await server.store.get(sid)
    assert session and session.attempts[0].ended_at is not None


@pytest.mark.asyncio
async def test_transcription_webhook_stores_provider_turn() -> None:
    app, server, _, _, _, _ = fixture(anam_fail=True)
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        raw, headers = signed(
            {
                "conversation_id": "c1",
                "event_type": "application.transcription_ready",
                "timestamp": "one",
                "properties": {"transcript": [{"role": "user", "content": "hello"}]},
            }
        )
        await c.post("/persona/webhooks/tavus", content=raw, headers=headers)
    session = await server.store.get(sid)
    assert session and session.history[0].source == "provider"


@pytest.mark.asyncio
async def test_anam_stop_retries_once_on_502() -> None:
    with respx.mock:
        route = respx.post("https://api.anam.ai/v1/sessions/a/stop").mock(
            side_effect=[httpx.Response(502), httpx.Response(200)]
        )
        await _OwnedAnam("key", "llm", sleep=_no_sleep).stop("a")
    assert route.call_count == 2


async def _no_sleep(seconds: float) -> None:
    return None


@pytest.mark.asyncio
async def test_anam_stop_404_is_ok_once_the_session_shows_ended() -> None:
    # 404 alone is inconclusive (SPEC §10.3); the lookup's endTime confirms the stop.
    with respx.mock:
        route = respx.post("https://api.anam.ai/v1/sessions/a/stop").mock(
            return_value=httpx.Response(404)
        )
        respx.get("https://api.anam.ai/v1/sessions/a").mock(
            return_value=httpx.Response(200, json={"id": "a", "endTime": "2026-12-19T12:00:00Z"})
        )
        await _OwnedAnam("key", "llm").stop("a")
    assert route.call_count == 1


def test_anam_token_body_contains_marker_llm_and_voice_options() -> None:
    persona = load_personas(FIXTURES)[0]
    session = Session("ps_" + "a" * 26, persona, "anam")
    body = _OwnedAnam("key", "llm").token_body(session, persona)
    config = body["personaConfig"]
    assert body["maxSessions"] == 1
    assert config["llmId"] == "llm"  # type: ignore[index]
    assert "[[psdk:" in config["systemPrompt"]  # type: ignore[index]
    assert config["voiceDetectionOptions"]["endOfSpeechSensitivity"] == 0.5  # type: ignore[index]
    assert persona.prompt not in str(body)


def test_tavus_pal_body_disables_speculation_and_perception() -> None:
    persona = load_personas(FIXTURES)[0]
    body = TavusAdapter("k", "secret", "c", "https://host").pal_body(persona)
    layers = body["layers"]
    assert layers["llm"]["speculative_inference"] is False  # type: ignore[index]
    assert layers["llm"]["base_url"] == "https://host/persona/brain/v1"  # type: ignore[index]
    assert layers["llm"]["api_key"] == "secret"  # type: ignore[index]
    assert layers["perception"]["perception_model"] == "off"  # type: ignore[index]


def test_tavus_conversation_body_has_auth_callback_and_marker() -> None:
    persona = load_personas(FIXTURES)[0]
    session = Session("ps_" + "a" * 26, persona, "tavus")
    body = TavusAdapter("k", "s", "callback", "https://host").conversation_body(
        session, persona, "pal"
    )
    assert body["require_auth"] is True
    assert body["callback_secret"] == "callback"
    assert body["callback_url"] == "https://host/persona/webhooks/tavus"
    assert "[[psdk:" in str(body["conversational_context"])


@pytest.mark.asyncio
@pytest.mark.parametrize("status,body", [(404, ""), (400, "already ended")])
async def test_tavus_end_already_ended_is_ok(status: int, body: str) -> None:
    with respx.mock:
        route = respx.post("https://tavusapi.com/v2/conversations/c/end").mock(
            return_value=httpx.Response(status, text=body)
        )
        if status == 400:
            respx.get("https://tavusapi.com/v2/conversations/c").respond(json={"status": "ended"})
        await TavusAdapter("k", "s", "c", "https://host").stop("c")
    assert route.call_count == 1
