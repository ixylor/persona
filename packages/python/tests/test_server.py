"""Session, brain and webhook route behavior."""

from collections.abc import AsyncIterator
from pathlib import Path
from typing import Literal

import httpx
import pytest
from _live_keys import live_marker
from fastapi import FastAPI

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona.config import ProviderName
from ixylor_persona.models import Session, TranscriptTurn

FIXTURES = Path(__file__).parent / "personas"


class FakeAdapter:
    """In-process provider boundary."""

    def __init__(self, name: ProviderName, fail: bool = False) -> None:
        self.name = name
        self.fail = fail
        self.stopped: list[str] = []
        self.latest_key: str | None = None

    async def start(self, session: Session, persona: object) -> dict[str, str]:
        self.latest_key = session.attempt_key()
        if self.fail:
            raise RuntimeError("provider failed")
        if self.name == "anam":
            return {"type": "anam", "session_token": "token"}
        return {
            "type": "tavus",
            "conversation_id": "c1",
            "room_url": "https://daily/c1",
            "meeting_token": "mt",
        }

    async def stop(self, provider_session_id: str) -> None:
        self.stopped.append(provider_session_id)

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        return True

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        return self.latest_key

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None:
        return None

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]:
        return "failover"


def fixture(anam_fail: bool = False, tavus_fail: bool = False, brain_fail: bool = False):
    """Create an ASGI test app and injectable boundaries."""
    seen: list[BrainContext] = []
    events: list[str] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        seen.append(ctx)
        yield "Hello"
        if brain_fail:
            raise RuntimeError("brain failed")
        yield " world"

    async def event(sid: str, kind: str) -> None:
        events.append(kind)

    anam = FakeAdapter("anam", anam_fail)
    tavus = FakeAdapter("tavus", tavus_fail)
    server = PersonaServer(
        personas=FIXTURES,
        brain=brain,
        public_base_url="https://host",
        brain_secret="secret",
        tavus_callback_secret="callback",
        adapters={"anam": anam, "tavus": tavus},
        on_session_event=event,
    )
    server._stop_retry_delays = (0.0, 0.0, 0.0)
    app = FastAPI()
    app.include_router(server.router, prefix="/persona")
    return app, server, anam, tavus, seen, events


def client(app: FastAPI) -> httpx.AsyncClient:
    """Build a local ASGI client."""
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def create(c: httpx.AsyncClient) -> dict[str, object]:
    """Create a coach session."""
    response = await c.post("/persona/sessions", json={"persona": "coach"})
    assert response.status_code == 200, response.text
    body: dict[str, object] = response.json()
    # Later session routes need the per-session capability token (H1).
    c.headers["Authorization"] = f"Bearer {body['client_token']}"
    return body


def brain_body(sid: str, user: str = "Hi", stream: bool = True) -> dict[str, object]:
    """Build a provider brain request."""
    return {
        "model": "m",
        "stream": stream,
        "messages": [
            {"role": "system", "content": f"placeholder {live_marker(sid)}"},
            {"role": "user", "content": user},
        ],
    }


@pytest.mark.asyncio
async def test_brain_uses_sdk_history_after_failover() -> None:
    app, _, _, _, seen, _ = fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        headers = {"Authorization": "Bearer secret"}
        url = "/persona/brain/chat/completions"
        await c.post(url, json=brain_body(sid, "first"), headers=headers)
        await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "anam", "reason": "stall"}
        )
        await c.post(url, json=brain_body(sid, "second"), headers=headers)
        assert seen[-1].provider == "tavus"
        assert seen[-1].messages == [
            {"role": "user", "content": "first"},
            {"role": "assistant", "content": "Hello world"},
            {"role": "user", "content": "second"},
        ]


def test_from_env_loads_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_PUBLIC_BASE_URL", "https://host")
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        yield "ok"

    # Inject local adapters so no provider key or network is needed.
    server = PersonaServer.from_env(
        personas=FIXTURES,
        brain=brain,
        adapters={"anam": FakeAdapter("anam"), "tavus": FakeAdapter("tavus")},
    )
    assert "coach" in server.personas
