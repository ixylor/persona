"""One provider contract shared by Anam, Tavus, and the fake adapter."""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from pathlib import Path

import httpx
import pytest
import respx
from _asgi import asgi_client
from fastapi import FastAPI

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona.config import Persona, load_personas
from ixylor_persona.models import Session
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.base import ProviderAdapter
from ixylor_persona.providers.tavus import TavusAdapter
from ixylor_persona.testing import FakeProviderAdapter

FIXTURES = Path(__file__).parents[1] / "personas"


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


@pytest.fixture(params=["anam", "tavus", "fake"])
def provider(request: pytest.FixtureRequest) -> Iterator[tuple[str, ProviderAdapter, Persona]]:
    """Supply each provider with mocked HTTP boundaries."""
    kind = str(request.param)
    persona = load_personas(FIXTURES)[0]
    with respx.mock:
        if kind == "anam":
            adapter: ProviderAdapter = _OwnedAnam("key", "llm")
            respx.post("https://api.anam.ai/v1/auth/session-token").mock(
                return_value=httpx.Response(200, json={"sessionToken": "tok"})
            )
            # Anam answers 200 for a stop of an already-ended session (idempotent).
            respx.post(
                "https://api.anam.ai/v1/sessions/3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19/stop"
            ).mock(return_value=httpx.Response(200))
            respx.get(
                "https://api.anam.ai/v1/sessions/3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19/transcript"
            ).mock(return_value=httpx.Response(404))
            respx.get("https://api.anam.ai/v1/sessions").mock(
                return_value=httpx.Response(200, json={"data": [], "meta": {"next": None}})
            )
            persona.failover.order = ["anam"]
        elif kind == "tavus":
            adapter = TavusAdapter("key", "secret", "callback", "https://host")
            respx.post("https://tavusapi.com/v2/conversations").mock(
                return_value=httpx.Response(
                    200,
                    json={
                        "conversation_id": "c1",
                        "conversation_url": "https://tavus.daily.co/c1",
                        "meeting_token": "tok",
                    },
                )
            )
            respx.post("https://tavusapi.com/v2/conversations/c1/end").mock(
                return_value=httpx.Response(404)
            )
            respx.get("https://tavusapi.com/v2/conversations").mock(
                return_value=httpx.Response(200, json={"data": [], "total_count": 0})
            )
            persona.failover.order = ["tavus"]
        else:
            adapter = FakeProviderAdapter("tavus")
            persona.failover.order = ["tavus"]
        yield kind, adapter, persona


@pytest.mark.asyncio
async def test_start_returns_valid_browser_credentials(
    provider: tuple[str, ProviderAdapter, Persona],
) -> None:
    kind, adapter, persona = provider
    session = Session("ps_" + "a" * 26, persona, adapter.name)
    credentials = await adapter.start(session, persona)
    assert credentials["type"] in ("anam", "tavus")
    if credentials["type"] == "anam":
        assert credentials["session_token"]
    else:
        assert credentials["conversation_id"] and credentials["room_url"]
        assert credentials["meeting_token"]
    await adapter.stop(
        "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19" if kind == "anam" else credentials["conversation_id"]
    )


@pytest.mark.asyncio
async def test_start_request_has_cost_caps(provider: tuple[str, ProviderAdapter, Persona]) -> None:
    kind, adapter, persona = provider
    session = Session("ps_" + "a" * 26, persona, adapter.name)
    credentials = await adapter.start(session, persona)
    if kind == "anam":
        body = respx.calls.last.request.content.decode()
        assert '"maxSessions":1' in body and '"silenceBeforeSessionEndSeconds":180' in body
    elif kind == "tavus":
        body = respx.calls.last.request.content.decode()
        assert '"max_call_duration":900' in body and '"participant_absent_timeout":60' in body
    else:
        assert persona.max_session_seconds <= 3600
    await adapter.stop(
        "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19" if kind == "anam" else credentials["conversation_id"]
    )


@pytest.mark.asyncio
async def test_stop_is_idempotent_and_tolerates_already_ended(
    provider: tuple[str, ProviderAdapter, Persona],
) -> None:
    kind, adapter, _ = provider
    identifier = "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19" if kind == "anam" else "c1"
    await adapter.stop(identifier)
    await adapter.stop(identifier)


@pytest.mark.parametrize(
    "status,expected", [(429, "failover"), (503, "failover"), (400, "config"), (401, "config")]
)
def test_classify_error_status_table(
    provider: tuple[str, ProviderAdapter, Persona], status: int, expected: str
) -> None:
    _, adapter, _ = provider
    response = httpx.Response(status, request=httpx.Request("POST", "https://provider.invalid/x"))
    error = httpx.HTTPStatusError("error", request=response.request, response=response)
    assert adapter.classify_error(error) == expected


@pytest.mark.parametrize("error", [httpx.ConnectError("offline"), httpx.ReadTimeout("slow")])
def test_classify_error_network_table(
    provider: tuple[str, ProviderAdapter, Persona], error: Exception
) -> None:
    _, adapter, _ = provider
    assert adapter.classify_error(error) == "failover"


@pytest.mark.asyncio
async def test_list_active_returns_list(provider: tuple[str, ProviderAdapter, Persona]) -> None:
    _, adapter, _ = provider
    assert isinstance(await adapter.list_active(), list)


@pytest.mark.asyncio
async def test_server_flow_pairs_start_with_stop(
    provider: tuple[str, ProviderAdapter, Persona],
) -> None:
    kind, adapter, persona = provider
    if kind == "anam":
        for resource in ("avatars/a1", "voices/v1"):
            respx.get(f"https://api.anam.ai/v1/{resource}").respond(json={})
        respx.get("https://api.anam.ai/v1/llms/llm").respond(
            json={"urls": [{"url": "https://host/persona/brain"}]}
        )
    if kind == "tavus":
        respx.get("https://tavusapi.com/v2/replicas/f1").respond(json={"status": "completed"})
        respx.get("https://tavusapi.com/v2/pals/p1").respond(
            json={"layers": {"llm": {"base_url": "https://host/persona/brain/v1"}}}
        )

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        yield "ok"

    server = PersonaServer(
        personas=[persona],
        brain=brain,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={adapter.name: adapter},
    )
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with asgi_client(app) as client:
        created = await client.post("/persona/sessions", json={"persona": persona.name})
        assert created.status_code == 200
        sid = created.json()["session_id"]
        client.headers["Authorization"] = f"Bearer {created.json()['client_token']}"
        if kind == "anam":
            await client.post(
                f"/persona/sessions/{sid}/provider-session",
                json={
                    "provider": "anam",
                    "provider_session_id": "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19",
                },
            )
        ended = await client.post(f"/persona/sessions/{sid}/end")
        assert ended.status_code == 200
    if kind == "fake":
        assert isinstance(adapter, FakeProviderAdapter)
        assert set(adapter.started) == adapter.stopped
    elif kind == "anam":
        assert respx.post(
            "https://api.anam.ai/v1/sessions/3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19/stop"
        ).called
    else:
        assert respx.post("https://tavusapi.com/v2/conversations/c1/end").called
