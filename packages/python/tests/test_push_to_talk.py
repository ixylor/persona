"""Push-to-talk commit-only gate (SPEC §4.2 turn route, §5.1 item 12).

In ``push_to_talk`` mode only a brain call whose last user message matches a hash the
browser committed may reach the application brain; every other call gets an empty
completion and leaves no trace. Tests assert real effects: brain invoked or not, stored
history, SSE body content and HTTP codes.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal

import httpx
import pytest
from _live_keys import live_marker
from fastapi import FastAPI

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona.brain import BrainRuns, handle_brain
from ixylor_persona.config import Persona, ProviderName, load_personas
from ixylor_persona.models import Session, TranscriptTurn
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.store import InMemoryStore

FIXTURES = Path(__file__).parent / "personas"
BRAIN = "/persona/brain/chat/completions"
BRAIN_AUTH = {"Authorization": "Bearer brain-secret"}


class Clock:
    """Mutable wall clock."""

    def __init__(self) -> None:
        self.now = datetime(2026, 12, 19, 12, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


class Provider:
    """Minimal provider boundary (start/stop only)."""

    def __init__(self, name: ProviderName) -> None:
        self.name: ProviderName = name
        self.counter = 0

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        self.counter += 1
        return {
            "type": "tavus",
            "conversation_id": f"c{self.counter}",
            "room_url": "https://daily/c",
            "meeting_token": "mt",
        }

    async def stop(self, provider_session_id: str) -> None:
        return None

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        return False

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        return None

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None:
        return None

    async def list_active(self) -> list[dict[str, object]]:
        return []

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]:
        return "failover"


class Recorder:
    """Application brain that records each invocation and the transcript hooks."""

    def __init__(self) -> None:
        self.calls: list[list[dict[str, str]]] = []
        self.hooked: list[tuple[str, str]] = []
        self.gate: asyncio.Event | None = None

    async def brain(self, ctx: BrainContext) -> AsyncIterator[str]:
        self.calls.append(list(ctx.messages))
        if self.gate is not None:
            await self.gate.wait()
        yield "Sure"
        yield " thing"

    async def on_transcript(self, sid: str, turn: TranscriptTurn) -> None:
        self.hooked.append((turn.role, turn.text))


def build(
    mode: Literal["hands_free", "push_to_talk"] = "push_to_talk",
) -> tuple[FastAPI, PersonaServer, Recorder, Clock]:
    personas = load_personas(FIXTURES)
    personas[0].failover.order = ["tavus"]
    personas[0].input.mode = mode
    recorder, clock = Recorder(), Clock()
    server = PersonaServer(
        personas=personas,
        brain=recorder.brain,
        public_base_url="https://host",
        brain_secret="brain-secret",
        tavus_callback_secret="callback-secret",
        adapters={"anam": Provider("anam"), "tavus": Provider("tavus")},
        on_transcript=recorder.on_transcript,
        clock=clock,
    )
    server._stop_retry_delays = (0.0,)
    app = FastAPI()
    app.include_router(server.router, prefix="/persona")
    return app, server, recorder, clock


def http(app: FastAPI) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


async def create(c: httpx.AsyncClient) -> tuple[str, str]:
    response = await c.post("/persona/sessions", json={"persona": "coach"})
    assert response.status_code == 200, response.text
    return str(response.json()["session_id"]), str(response.json()["client_token"])


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def sha(text: str) -> str:
    return hashlib.sha256(" ".join(text.split()).encode("utf-8")).hexdigest()


def brain_body(sid: str, user: str, *, stream: bool = True) -> dict[str, object]:
    return {
        "model": "m",
        "stream": stream,
        "messages": [
            {"role": "system", "content": f"placeholder {live_marker(sid)}"},
            {"role": "user", "content": user},
        ],
    }


async def commit(
    c: httpx.AsyncClient, sid: str, token: str, text: str, turn_id: str = "t1"
) -> httpx.Response:
    return await c.post(
        f"/persona/sessions/{sid}/turn",
        json={"action": "commit", "turn_id": turn_id, "text_sha256": sha(text)},
        headers=bearer(token),
    )


def content_of(sse: str) -> str:
    parts = []
    for line in sse.splitlines():
        if line.startswith("data: {"):
            delta = json.loads(line[6:])["choices"][0]["delta"]
            parts.append(delta.get("content", ""))
    return "".join(parts)


def assert_empty_completion(sse: str) -> None:
    chunks = [json.loads(line[6:]) for line in sse.splitlines() if line.startswith("data: {")]
    assert chunks[0]["choices"][0]["delta"] == {"role": "assistant"}
    assert chunks[-1]["choices"][0] == {"index": 0, "delta": {}, "finish_reason": "stop"}
    assert content_of(sse) == ""
    assert sse.endswith("data: [DONE]\n\n")


async def history(server: PersonaServer, sid: str) -> list[tuple[str, str]]:
    session = await server.store.get(sid)
    assert session is not None
    return [(t.role, t.text) for t in session.history]


# --- session input mode -----------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["hands_free", "push_to_talk"])
async def test_session_input_mode_starts_from_persona_input_mode(
    mode: Literal["hands_free", "push_to_talk"],
) -> None:
    app, server, _, _ = build(mode)
    async with http(app) as c:
        sid, _ = await create(c)
    session = await server.store.get(sid)
    assert session is not None and session.input_mode == mode


# --- gate -------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_mid_hold_brain_call_is_suppressed_without_brain_history_or_hooks(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, recorder, _ = build()
    caplog.set_level(logging.INFO, logger="ixylor_persona")
    async with http(app) as c:
        sid, _ = await create(c)
        result = await c.post(BRAIN, json=brain_body(sid, "so I was"), headers=BRAIN_AUTH)
    assert result.status_code == 200
    assert result.headers["content-type"].startswith("text/event-stream")
    assert_empty_completion(result.text)
    assert recorder.calls == [] and recorder.hooked == []
    assert await history(server, sid) == []
    suppressed = [r for r in caplog.records if getattr(r, "event", None) == "ptt.suppressed"]
    assert len(suppressed) == 1 and suppressed[0].levelno == logging.INFO
    assert getattr(suppressed[0], "session_id", None) == sid
    assert all("so I was" not in r.getMessage() for r in caplog.records)
    assert all("so I was" not in str(r.__dict__) for r in caplog.records)


@pytest.mark.asyncio
async def test_committed_call_replies_once_and_stores_one_user_turn() -> None:
    app, server, recorder, _ = build()
    text = "so I was  thinking\nabout dinner"
    async with http(app) as c:
        sid, token = await create(c)
        await c.post(BRAIN, json=brain_body(sid, "so I was"), headers=BRAIN_AUTH)
        committed = await commit(c, sid, token, text)
        result = await c.post(BRAIN, json=brain_body(sid, text), headers=BRAIN_AUTH)
    assert committed.status_code == 200
    assert committed.json() == {"ok": True, "mode": "push_to_talk"}
    assert content_of(result.text) == "Sure thing"
    assert len(recorder.calls) == 1
    assert recorder.calls[0] == [{"role": "user", "content": text}]
    assert await history(server, sid) == [("user", text), ("assistant", "Sure thing")]
    assert recorder.hooked == [("user", text), ("assistant", "Sure thing")]


@pytest.mark.asyncio
async def test_commit_hash_ignores_whitespace_and_perception_tags() -> None:
    app, _, recorder, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        await commit(c, sid, token, "hello there")
        result = await c.post(
            BRAIN,
            json=brain_body(sid, "<user_emotion>calm</user_emotion>  hello\n there "),
            headers=BRAIN_AUTH,
        )
    assert content_of(result.text) == "Sure thing" and len(recorder.calls) == 1


@pytest.mark.asyncio
async def test_commit_is_single_use_so_an_identical_second_call_is_suppressed() -> None:
    app, server, recorder, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        await commit(c, sid, token, "hello")
        first = await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
        second = await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
    assert content_of(first.text) == "Sure thing"
    assert_empty_completion(second.text)
    assert len(recorder.calls) == 1
    assert await history(server, sid) == [("user", "hello"), ("assistant", "Sure thing")]


@pytest.mark.asyncio
async def test_expired_commit_is_suppressed() -> None:
    app, server, recorder, clock = build()
    async with http(app) as c:
        sid, token = await create(c)
        await commit(c, sid, token, "hello")
        clock.now += timedelta(seconds=30, milliseconds=1)
        result = await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
    assert_empty_completion(result.text)
    assert recorder.calls == [] and await history(server, sid) == []


@pytest.mark.asyncio
async def test_commit_is_still_valid_just_before_expiry() -> None:
    app, _, recorder, clock = build()
    async with http(app) as c:
        sid, token = await create(c)
        await commit(c, sid, token, "hello")
        clock.now += timedelta(seconds=29)
        result = await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
    assert content_of(result.text) == "Sure thing" and len(recorder.calls) == 1


@pytest.mark.asyncio
async def test_trailing_piece_finalised_after_commit_is_suppressed() -> None:
    app, server, recorder, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        await commit(c, sid, token, "book a table for two")
        await c.post(BRAIN, json=brain_body(sid, "book a table for two"), headers=BRAIN_AUTH)
        trailing = await c.post(BRAIN, json=brain_body(sid, "for two"), headers=BRAIN_AUTH)
    assert_empty_completion(trailing.text)
    assert len(recorder.calls) == 1
    assert await history(server, sid) == [
        ("user", "book a table for two"),
        ("assistant", "Sure thing"),
    ]


@pytest.mark.asyncio
async def test_hands_free_mode_answers_every_call() -> None:
    app, server, recorder, _ = build("hands_free")
    async with http(app) as c:
        sid, _ = await create(c)
        first = await c.post(BRAIN, json=brain_body(sid, "one"), headers=BRAIN_AUTH)
        second = await c.post(BRAIN, json=brain_body(sid, "two"), headers=BRAIN_AUTH)
    assert content_of(first.text) == content_of(second.text) == "Sure thing"
    assert len(recorder.calls) == 2
    assert [r for r, _ in await history(server, sid)] == ["user", "assistant"] * 2


@pytest.mark.asyncio
async def test_switching_to_push_to_talk_starts_suppressing() -> None:
    app, _, recorder, _ = build("hands_free")
    async with http(app) as c:
        sid, token = await create(c)
        switched = await c.post(
            f"/persona/sessions/{sid}/turn",
            json={"action": "mode", "mode": "push_to_talk"},
            headers=bearer(token),
        )
        result = await c.post(BRAIN, json=brain_body(sid, "hey"), headers=BRAIN_AUTH)
    assert switched.status_code == 200
    assert switched.json() == {"ok": True, "mode": "push_to_talk"}
    assert_empty_completion(result.text) and recorder.calls == []


@pytest.mark.asyncio
async def test_mode_switch_to_hands_free_clears_pending_commits() -> None:
    app, server, recorder, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        await commit(c, sid, token, "hello")
        await c.post(
            f"/persona/sessions/{sid}/turn",
            json={"action": "mode", "mode": "hands_free"},
            headers=bearer(token),
        )
        session = await server.store.get(sid)
        assert session is not None and session.input_mode == "hands_free"
        assert session.ptt_commits == []
        await c.post(
            f"/persona/sessions/{sid}/turn",
            json={"action": "mode", "mode": "push_to_talk"},
            headers=bearer(token),
        )
        result = await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
    assert_empty_completion(result.text) and recorder.calls == []


@pytest.mark.asyncio
async def test_only_the_eight_newest_commits_are_kept() -> None:
    app, server, recorder, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        for index in range(9):
            await commit(c, sid, token, f"turn {index}", turn_id=f"t{index}")
        session = await server.store.get(sid)
        assert session is not None and len(session.ptt_commits) == 8
        oldest = await c.post(BRAIN, json=brain_body(sid, "turn 0"), headers=BRAIN_AUTH)
        newest = await c.post(BRAIN, json=brain_body(sid, "turn 8"), headers=BRAIN_AUTH)
    assert_empty_completion(oldest.text)
    assert content_of(newest.text) == "Sure thing" and len(recorder.calls) == 1


@pytest.mark.asyncio
async def test_recommitting_the_same_turn_id_replaces_its_hash() -> None:
    app, _, recorder, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        await commit(c, sid, token, "first draft", turn_id="t1")
        await commit(c, sid, token, "final text", turn_id="t1")
        old = await c.post(BRAIN, json=brain_body(sid, "first draft"), headers=BRAIN_AUTH)
        new = await c.post(BRAIN, json=brain_body(sid, "final text"), headers=BRAIN_AUTH)
    assert_empty_completion(old.text)
    assert content_of(new.text) == "Sure thing" and len(recorder.calls) == 1


@pytest.mark.asyncio
async def test_suppressed_call_shape_for_stream_false() -> None:
    app, server, recorder, _ = build()
    async with http(app) as c:
        sid, _ = await create(c)
        result = await c.post(BRAIN, json=brain_body(sid, "um", stream=False), headers=BRAIN_AUTH)
    assert result.status_code == 200
    payload = result.json()
    assert payload["object"] == "chat.completion" and payload["model"] == "m"
    assert payload["id"].startswith("chatcmpl-")
    assert payload["choices"] == [
        {"index": 0, "message": {"role": "assistant", "content": ""}, "finish_reason": "stop"}
    ]
    assert recorder.calls == [] and await history(server, sid) == []


@pytest.mark.asyncio
async def test_committed_call_with_stream_false_answers() -> None:
    app, _, recorder, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        await commit(c, sid, token, "hi")
        result = await c.post(BRAIN, json=brain_body(sid, "hi", stream=False), headers=BRAIN_AUTH)
    assert result.json()["choices"][0]["message"]["content"] == "Sure thing"
    assert len(recorder.calls) == 1


# --- H12 coalescing ---------------------------------------------------------------------


@pytest.mark.asyncio
async def test_concurrent_duplicates_of_a_suppressed_call_are_all_suppressed() -> None:
    app, server, recorder, _ = build()
    async with http(app) as c:
        sid, _ = await create(c)
        results = await asyncio.gather(
            *(c.post(BRAIN, json=brain_body(sid, "wait"), headers=BRAIN_AUTH) for _ in range(3))
        )
    for result in results:
        assert_empty_completion(result.text)
    assert recorder.calls == [] and await history(server, sid) == []


@pytest.mark.asyncio
async def test_suppressed_call_is_never_replayed_and_does_not_mark_a_retry() -> None:
    app, server, recorder, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
        await commit(c, sid, token, "hello")
        committed = await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
    assert content_of(committed.text) == "Sure thing"
    assert recorder.calls == [[{"role": "user", "content": "hello"}]]
    assert await history(server, sid) == [("user", "hello"), ("assistant", "Sure thing")]


@pytest.mark.asyncio
async def test_in_flight_duplicate_of_committed_call_joins_it_without_a_second_brain_run() -> None:
    app, server, recorder, _ = build()
    recorder.gate = asyncio.Event()
    async with http(app) as c:
        sid, token = await create(c)
        await commit(c, sid, token, "hello")
        first = asyncio.create_task(
            c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
        )
        while not recorder.calls:
            await asyncio.sleep(0)
        second = asyncio.create_task(
            c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
        )
        await asyncio.sleep(0.01)
        recorder.gate.set()
        results = await asyncio.gather(first, second)
    assert len(recorder.calls) == 1
    assert [content_of(r.text) for r in results] == ["Sure thing", "Sure thing"]
    assert await history(server, sid) == [("user", "hello"), ("assistant", "Sure thing")]


@pytest.mark.asyncio
async def test_in_flight_hands_free_generation_is_not_joined_after_switching_to_ptt() -> None:
    app, _, recorder, _ = build("hands_free")
    recorder.gate = asyncio.Event()
    async with http(app) as c:
        sid, token = await create(c)
        first = asyncio.create_task(
            c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
        )
        while not recorder.calls:
            await asyncio.sleep(0)
        await c.post(
            f"/persona/sessions/{sid}/turn",
            json={"action": "mode", "mode": "push_to_talk"},
            headers=bearer(token),
        )
        second = await c.post(BRAIN, json=brain_body(sid, "hello"), headers=BRAIN_AUTH)
        recorder.gate.set()
        await first
    assert_empty_completion(second.text)
    assert len(recorder.calls) == 1


@pytest.mark.asyncio
async def test_handle_brain_without_commit_gate_suppresses_push_to_talk_calls() -> None:
    sid = "ps_" + "a" * 26
    store = InMemoryStore()
    session = Session(sid, load_personas(FIXTURES)[0], "anam")
    session.input_mode = "push_to_talk"
    await store.create(session)
    recorder = Recorder()

    class _Req:
        async def json(self) -> object:
            return brain_body(sid, "hi", stream=False)

    response = await handle_brain(_Req(), store, recorder.brain, runs=BrainRuns())  # type: ignore[arg-type]
    assert json.loads(bytes(response.body))["choices"][0]["message"]["content"] == ""
    assert recorder.calls == []


# --- route ------------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("token", [None, "wrong-token-value"])
async def test_turn_route_rejects_missing_or_wrong_token(token: str | None) -> None:
    app, server, _, _ = build()
    async with http(app) as c:
        sid, _ = await create(c)
        result = await c.post(
            f"/persona/sessions/{sid}/turn",
            json={"action": "mode", "mode": "hands_free"},
            headers=bearer(token) if token else {},
        )
    assert result.status_code == 401
    session = await server.store.get(sid)
    assert session is not None and session.input_mode == "push_to_talk"


@pytest.mark.asyncio
async def test_turn_route_with_malformed_sid_is_404() -> None:
    app, _, _, _ = build()
    async with http(app) as c:
        _, token = await create(c)
        result = await c.post(
            "/persona/sessions/nope/turn",
            json={"action": "mode", "mode": "hands_free"},
            headers=bearer(token),
        )
    assert result.status_code == 404


@pytest.mark.asyncio
async def test_turn_route_on_ended_session_is_410() -> None:
    app, server, _, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        await c.post(f"/persona/sessions/{sid}/end", headers=bearer(token))
        result = await commit(c, sid, token, "hello")
    assert result.status_code == 410 and result.json()["detail"] == {"error": "session_ended"}
    session = await server.store.get(sid)
    assert session is not None and session.ptt_commits == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body",
    [
        {},
        {"action": "hold"},
        {"action": "mode", "mode": "walkie"},
        {"action": "mode"},
        {"action": "commit", "turn_id": "t1"},
        {"action": "commit", "turn_id": "t1", "text_sha256": "A" * 64},
        {"action": "commit", "turn_id": "t1", "text_sha256": "a" * 63},
        {"action": "commit", "turn_id": "", "text_sha256": "a" * 64},
        {"action": "commit", "turn_id": "x" * 65, "text_sha256": "a" * 64},
        {"action": "commit", "turn_id": "bad id!", "text_sha256": "a" * 64},
        {"action": "commit", "turn_id": "t1", "text_sha256": "a" * 64, "text": "leak"},
    ],
)
async def test_turn_route_rejects_invalid_bodies_with_422(body: dict[str, object]) -> None:
    app, server, _, _ = build()
    async with http(app) as c:
        sid, token = await create(c)
        result = await c.post(f"/persona/sessions/{sid}/turn", json=body, headers=bearer(token))
    assert result.status_code == 422
    session = await server.store.get(sid)
    assert session is not None and session.ptt_commits == []
    assert session.input_mode == "push_to_talk"


@pytest.mark.asyncio
async def test_commit_in_hands_free_mode_is_accepted_but_inert() -> None:
    app, server, recorder, _ = build("hands_free")
    async with http(app) as c:
        sid, token = await create(c)
        result = await commit(c, sid, token, "hello")
        await c.post(BRAIN, json=brain_body(sid, "other"), headers=BRAIN_AUTH)
    assert result.json() == {"ok": True, "mode": "hands_free"}
    assert len(recorder.calls) == 1
    session = await server.store.get(sid)
    assert session is not None and session.ptt_commits == []


# --- Anam filler phrases ----------------------------------------------------------------


def test_anam_token_body_turns_filler_phrases_off() -> None:
    persona = load_personas(FIXTURES)[0]
    session = Session("ps_" + "a" * 26, persona, "anam")
    adapter = AnamAdapter("key", "llm")
    body = adapter.token_body(session, persona)
    assert body["personaConfig"]["useFillerPhrases"] is False  # type: ignore[index]


# --- contract ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        {"action": "mode", "mode": "push_to_talk"},
        {"action": "commit", "turn_id": "t-1_A", "text_sha256": "0" * 64},
        {"action": "commit", "turn_id": "t1", "text_sha256": "G" * 64},
        {"action": "mode", "mode": "push_to_talk", "extra": 1},
        {"action": "release"},
    ],
)
def test_turn_request_contract_accepts_exactly_what_the_route_accepts(
    body: dict[str, object],
) -> None:
    from pydantic import TypeAdapter, ValidationError

    from ixylor_persona.contracts import _TurnRequest
    from ixylor_persona.server import _TurnAction

    def accepts(validate: Callable[[object], object]) -> bool:
        try:
            validate(body)
        except ValidationError:
            return False
        return True

    route = TypeAdapter(_TurnAction).validate_python
    assert accepts(route) == accepts(_TurnRequest.model_validate)
