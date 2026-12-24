"""Local mode: real sessions and the real brain route, with no provider."""

from collections.abc import AsyncIterator

import httpx
import pytest
from fastapi import FastAPI

from ixylor_persona import AnamSettings, BrainContext, PersonaServer, TranscriptTurn, build_persona
from ixylor_persona.brain import ptt_text_hash
from ixylor_persona.local import local_persona_server


@pytest.fixture(autouse=True)
def _no_keys(monkeypatch) -> None:
    monkeypatch.delenv("ANAM_API_KEY", raising=False)
    monkeypatch.delenv("TAVUS_API_KEY", raising=False)


def _http(server: PersonaServer, host: str = "127.0.0.1") -> httpx.AsyncClient:
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    transport = httpx.ASGITransport(app=app, client=(host, 1234))
    return httpx.AsyncClient(transport=transport, base_url="http://localhost")


async def _start(server: PersonaServer, mode: str = "hands_free") -> dict:
    persona = build_persona(
        prompt="Be brief.",
        providers=["anam"],
        anam=AnamSettings(avatar_id="any", voice_id="any"),
        input_mode=mode,  # type: ignore[arg-type]
    )
    return (await server.create_session(persona, user_id="u1")).model_dump(mode="json")


def _call(grant: dict) -> str:
    return str(grant["credentials"]["session_token"])


async def test_what_the_user_types_is_answered_by_the_application_brain() -> None:
    heard: list[tuple[str, str]] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        yield f"{ctx.persona.prompt} {ctx.messages[-1]['content']}!"

    async def on_transcript(_sid: str, turn: TranscriptTurn) -> None:
        heard.append((turn.role, turn.text))

    server = local_persona_server(brain, on_transcript=on_transcript)
    async with _http(server) as http, server.lifespan(FastAPI()):
        grant = await _start(server)
        answer = await http.post("/persona/local/say", json={"call": _call(grant), "text": "Hi"})
        await server._hooks.idle()
    assert "Be brief. Hi!" in answer.text
    assert heard == [("user", "Hi"), ("assistant", "Be brief. Hi!")]


async def test_push_to_talk_still_needs_a_committed_turn() -> None:
    server = local_persona_server()
    async with _http(server) as http, server.lifespan(FastAPI()):
        grant = await _start(server, "push_to_talk")
        say = {"call": _call(grant), "text": "Hi"}
        held_back = await http.post("/persona/local/say", json=say)
        await http.post(
            f"/persona/sessions/{grant['session_id']}/turn",
            headers={"Authorization": f"Bearer {grant['client_token']}"},
            json={"action": "commit", "turn_id": "turn-0001", "text_sha256": ptt_text_hash("Hi")},
        )
        answered = await http.post("/persona/local/say", json=say)
    assert "You said" not in held_back.text
    assert "You said: Hi" in answered.text


@pytest.mark.parametrize("key", ["ANAM_API_KEY", "TAVUS_API_KEY"])
def test_refuses_to_start_next_to_provider_keys(key: str, monkeypatch) -> None:
    monkeypatch.setenv(key, "real")
    with pytest.raises(ValueError, match="refuses to start"):
        local_persona_server()


def test_refuses_provider_options() -> None:
    with pytest.raises(ValueError, match="anam_api_key"):
        local_persona_server(anam_api_key="real")


async def test_other_computers_cannot_speak() -> None:
    server = local_persona_server()
    async with _http(server, host="203.0.113.7") as http, server.lifespan(FastAPI()):
        grant = await _start(server)
        response = await http.post("/persona/local/say", json={"call": _call(grant), "text": "Hi"})
    assert (response.status_code, response.json()["detail"]["error"]) == (403, "local_only")


async def test_the_session_id_alone_does_not_let_anyone_speak() -> None:
    server = local_persona_server()
    async with _http(server) as http, server.lifespan(FastAPI()):
        grant = await _start(server)
        sid = grant["session_id"]
        guessed = await http.post("/persona/local/say", json={"call": sid, "text": "Hi"})
        await http.post(
            f"/persona/sessions/{sid}/end",
            headers={"Authorization": f"Bearer {grant['client_token']}"},
        )
        ended = await http.post("/persona/local/say", json={"call": _call(grant), "text": "Hi"})
    assert sid not in _call(grant)
    assert (guessed.status_code, ended.status_code) == (404, 404)


async def test_brain_route_stays_protected() -> None:
    server = local_persona_server()
    async with _http(server) as http, server.lifespan(FastAPI()):
        response = await http.post("/persona/brain/chat/completions", json={"messages": []})
    assert response.status_code == 401


async def test_tavus_personas_run_locally_too() -> None:
    server = local_persona_server()
    async with _http(server) as http, server.lifespan(FastAPI()):
        persona = build_persona(
            prompt="p",
            providers=["tavus"],
            tavus={"face_id": "any"},  # type: ignore[arg-type]
        )
        grant = (await server.create_session(persona)).model_dump(mode="json")
        call = grant["credentials"]["conversation_id"]
        answer = await http.post("/persona/local/say", json={"call": call, "text": "Hi"})
    assert "You said: Hi" in answer.text


@pytest.mark.parametrize(
    "headers",
    [{"Host": "evil.example"}, {"X-Forwarded-For": "203.0.113.7"}],
)
async def test_a_proxy_on_this_computer_does_not_let_others_in(headers: dict[str, str]) -> None:
    server = local_persona_server()
    async with _http(server) as http, server.lifespan(FastAPI()):
        grant = await _start(server)
        say = {"call": _call(grant), "text": "Hi"}
        refused = await http.post("/persona/local/say", json=say, headers=headers)
        own = await http.post("/persona/local/say", json=say, headers={"X-Forwarded-For": "::1"})
    assert (refused.status_code, own.status_code) == (403, 200)


async def test_local_mode_takes_built_in_models() -> None:
    async def model(_ctx: BrainContext) -> AsyncIterator[str]:
        yield "From the model"

    server = local_persona_server(brains={"mine": model}, brain_order=["mine"])
    async with _http(server) as http, server.lifespan(FastAPI()):
        grant = await _start(server)
        answer = await http.post("/persona/local/say", json={"call": _call(grant), "text": "Hi"})
    assert "From the model" in answer.text
