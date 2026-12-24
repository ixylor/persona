"""Brain validation, cancellation, callback, and detached-store failure paths."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
from fastapi import Request
from starlette.responses import JSONResponse, StreamingResponse

from ixylor_persona.brain import handle_brain
from ixylor_persona.config import load_personas
from ixylor_persona.models import BrainContext, Session, TranscriptTurn
from ixylor_persona.store import InMemoryStore

FIXTURES = Path(__file__).parent / "personas"
SID = "ps_" + "a" * 26


def request_for(body: bytes, *, disconnect: bool = False) -> Request:
    """Construct a Starlette request with controlled disconnect state."""
    first = True

    async def receive() -> dict[str, object]:
        nonlocal first
        if first:
            first = False
            return {"type": "http.request", "body": body, "more_body": False}
        return {
            "type": "http.disconnect" if disconnect else "http.request",
            "body": b"",
            "more_body": False,
        }

    return Request({"type": "http", "method": "POST", "path": "/", "headers": []}, receive)


def payload(*, messages: list[dict[str, str]] | None = None, stream: bool = True) -> bytes:
    """Encode a provider chat request."""
    return json.dumps(
        {
            "model": "m",
            "stream": stream,
            "messages": messages
            if messages is not None
            else [
                {"role": "system", "content": f"[[psdk:{SID}]]"},
                {"role": "user", "content": "hi"},
            ],
        }
    ).encode()


async def store_with_session() -> InMemoryStore:
    """Create one active session."""
    store = InMemoryStore()
    await store.create(Session(SID, load_personas(FIXTURES)[0], "anam"))
    return store


async def simple_brain(ctx: BrainContext) -> AsyncIterator[str]:
    yield "ok"


@pytest.mark.asyncio
@pytest.mark.parametrize("raw", [b"{}", b"[]", b"{broken"])
async def test_invalid_brain_request_returns_400(raw: bytes) -> None:
    response = await handle_brain(request_for(raw), await store_with_session(), simple_brain)
    assert isinstance(response, JSONResponse) and response.status_code == 400


@pytest.mark.asyncio
async def test_brain_request_without_user_turn_returns_400() -> None:
    raw = payload(messages=[{"role": "system", "content": f"[[psdk:{SID}]]"}])
    response = await handle_brain(request_for(raw), await store_with_session(), simple_brain)
    assert isinstance(response, JSONResponse) and response.status_code == 400


@pytest.mark.asyncio
async def test_missing_marker_nonstream_returns_json_404() -> None:
    raw = payload(messages=[{"role": "user", "content": "hi"}], stream=False)
    response = await handle_brain(request_for(raw), await store_with_session(), simple_brain)
    assert isinstance(response, JSONResponse) and response.status_code == 404


@pytest.mark.asyncio
async def test_store_disappearing_after_append_returns_404() -> None:
    class DisappearingStore(InMemoryStore):
        reads = 0

        async def get(self, session_id: str) -> Session | None:
            self.reads += 1
            return await super().get(session_id) if self.reads == 1 else None

    store = DisappearingStore()
    await store.create(Session(SID, load_personas(FIXTURES)[0], "anam"))
    response = await handle_brain(request_for(payload()), store, simple_brain)
    assert isinstance(response, JSONResponse) and response.status_code == 404


@pytest.mark.asyncio
async def test_request_disconnect_sets_cancelled_event() -> None:
    seen: list[BrainContext] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        seen.append(ctx)
        yield "unused"

    response = await handle_brain(
        request_for(payload(), disconnect=True), await store_with_session(), brain
    )
    assert isinstance(response, StreamingResponse)
    chunks = [chunk async for chunk in response.body_iterator]
    assert len(chunks) == 1
    assert not seen  # callback is never started after early disconnect


@pytest.mark.asyncio
async def test_brain_non_string_chunk_ends_cleanly() -> None:
    async def invalid_brain(ctx: BrainContext) -> AsyncIterator[str]:
        yield 42  # type: ignore[misc]

    response = await handle_brain(request_for(payload()), await store_with_session(), invalid_brain)
    assert isinstance(response, StreamingResponse)
    chunks = [chunk async for chunk in response.body_iterator]
    assert chunks[-1] == "data: [DONE]\n\n"


@pytest.mark.asyncio
async def test_cancelling_stream_closes_pending_brain_work() -> None:
    entered = asyncio.Event()
    closed = asyncio.Event()
    seen: list[BrainContext] = []

    async def slow_brain(ctx: BrainContext) -> AsyncIterator[str]:
        seen.append(ctx)
        entered.set()
        try:
            await asyncio.Event().wait()
            yield "never"
        finally:
            closed.set()

    response = await handle_brain(request_for(payload()), await store_with_session(), slow_brain)
    assert isinstance(response, StreamingResponse)
    iterator = response.body_iterator
    await anext(iterator)
    task = asyncio.create_task(anext(iterator))
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert seen[0].cancelled.is_set() and closed.is_set()


@pytest.mark.asyncio
async def test_success_calls_transcript_hook_for_user_and_assistant() -> None:
    turns: list[TranscriptTurn] = []

    async def on_transcript(sid: str, turn: TranscriptTurn) -> None:
        turns.append(turn)

    response = await handle_brain(
        request_for(payload()),
        await store_with_session(),
        simple_brain,
        on_transcript=on_transcript,
    )
    assert isinstance(response, StreamingResponse)
    _ = [chunk async for chunk in response.body_iterator]
    await asyncio.sleep(0.01)  # callbacks run in the background
    assert [turn.role for turn in turns] == ["user", "assistant"]
