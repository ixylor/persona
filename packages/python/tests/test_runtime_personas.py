"""Request-time persona isolation and Tavus PAL provisioning at the HTTP boundary."""

import asyncio
import json
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
import respx
from _asgi import asgi_client
from fastapi import FastAPI

from ixylor_persona import BrainContext, InMemoryStore, PersonaServer, SessionStartError
from ixylor_persona.config import Persona
from ixylor_persona.models import Session
from ixylor_persona.providers.base import AmbiguousStartError
from ixylor_persona.providers.tavus import TavusAdapter

BASE = "/persona/sessions"
PALS = "https://tavusapi.com/v2/pals"
CONVERSATIONS = "https://tavusapi.com/v2/conversations"


def _voice_persona(voice_id: str) -> Persona:
    return Persona.model_validate(
        {"name": "coach", **_persona(tts={"engine": "cartesia", "external_voice_id": voice_id})}
    )


async def _brain(ctx: BrainContext) -> AsyncIterator[str]:
    yield "ok"


def _app(server: PersonaServer) -> FastAPI:
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    return app


def _persona(prompt: str = "prompt", **voice: object) -> dict[str, object]:
    return {
        "prompt": prompt,
        "failover": {},
        "providers": {"tavus": {"face_id": "face", **voice}},
    }


@respx.mock
async def test_default_and_runtime_pal_precedence_and_restart_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for key, value in {
        "TAVUS_API_KEY": "tk",
        "TAVUS_PAL_ID": "deployment-pal",
        "PERSONA_BRAIN_SECRET": "secret",
        "PERSONA_PUBLIC_BASE_URL": "https://host",
        "PERSONA_TAVUS_CALLBACK_SECRET": "callback",
        "PERSONA_PROVIDER_ORDER": "tavus",
        "PRIVATE_TTS_KEY": "private-voice",
    }.items():
        monkeypatch.setenv(key, value)
    respx.get(CONVERSATIONS).respond(json={"data": [], "total_count": 0})
    respx.get(PALS).respond(json={"data": [], "total_count": 0})
    pal = respx.post(PALS).respond(json={"pal_id": "runtime-pal"})
    create = respx.post(CONVERSATIONS).respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/c1",
            "meeting_token": "mt",
        }
    )
    respx.post(f"{CONVERSATIONS}/c1/end").respond(200)
    respx.get(f"{CONVERSATIONS}/c1").respond(404)

    for path in ("replicas/face", "replicas/face-2", "replicas/face-3"):
        respx.get(f"https://tavusapi.com/v2/{path}").respond(json={"status": "completed"})
    for pal_id in ("deployment-pal", "explicit-pal"):
        respx.get(f"{PALS}/{pal_id}").respond(
            json={"layers": {"llm": {"base_url": "https://host/persona/brain/v1"}}}
        )
    respx.get(f"{PALS}/runtime-pal").mock(
        side_effect=lambda request: httpx.Response(
            200, json=json.loads(pal.calls.last.request.content)
        )
    )

    for index, name in enumerate(["default", "explicit", "runtime", "runtime"]):
        config = _persona()
        if name == "explicit":
            config = _persona(pal_id="explicit-pal")
        if name == "runtime":
            config = _persona(
                f"private prompt {index}",
                face_id=f"face-{index}",
                tts={
                    "engine": "cartesia",
                    "external_voice_id": "voice",
                    "api_key_env": "PRIVATE_TTS_KEY",
                },
            )
            config["greeting"] = f"Hi {index}"
        draft = Persona.model_validate({"name": name, **config})
        server = PersonaServer.from_env(
            brain=_brain,
            store=InMemoryStore(tavus_pal_cache_path=tmp_path / "pals.sqlite"),
        )
        async with asgi_client(_app(server)) as http:
            grant = await server.create_session(draft)
            assert "private-voice" not in grant.model_dump_json()
            end = await http.post(
                f"{BASE}/{grant.session_id}/end",
                headers={"Authorization": f"Bearer {grant.client_token}"},
            )
            assert end.status_code == 200

    requests = [json.loads(call.request.content) for call in create.calls]
    assert [request["pal_id"] for request in requests] == [
        "deployment-pal",
        "explicit-pal",
        "runtime-pal",
        "runtime-pal",
    ]
    assert requests[-1]["face_id"] == "face-3" and requests[-1]["custom_greeting"] == "Hi 3"
    assert pal.call_count == 1
    body = json.loads(pal.calls.last.request.content)
    assert body["pal_name"].startswith("ixylor-persona-runtime-")
    assert not body["layers"]["llm"]["speculative_inference"]
    assert body["layers"]["tts"]["api_key"] == "private-voice"
    assert "private prompt" not in json.dumps(body) + json.dumps(requests)


@respx.mock
async def test_runtime_pal_concurrent_starts_share_a_pal() -> None:
    provisioning = asyncio.Event()
    provisioned = asyncio.Event()
    listing = respx.get(PALS).respond(json={"data": [], "total_count": 0})

    async def create_pal(request: httpx.Request) -> httpx.Response:
        provisioning.set()
        await provisioned.wait()
        return httpx.Response(200, json={"pal_id": "runtime-pal"})

    pal = respx.post(PALS).mock(side_effect=create_pal)
    create = respx.post(CONVERSATIONS).respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/c1",
            "meeting_token": "mt",
        }
    )
    respx.post(f"{CONVERSATIONS}/c1/end").respond(200)
    adapter = TavusAdapter("tk", "secret", "callback", "https://host", default_pal_id="default")
    persona = _voice_persona("voice")
    sessions = [Session("ps_" + digit * 26, persona, "tavus") for digit in ("1", "2")]
    try:
        async with asyncio.TaskGroup() as tasks:
            first = tasks.create_task(adapter.start(sessions[0], persona))
            await provisioning.wait()
            second = tasks.create_task(adapter.start(sessions[1], persona))
            asyncio.get_running_loop().call_soon(provisioned.set)
        for grant in (first.result(), second.result()):
            await adapter.stop(grant["conversation_id"])
    finally:
        await adapter.aclose()

    assert listing.call_count == pal.call_count == 1 and create.call_count == 2


@respx.mock
async def test_runtime_pal_reuses_exact_name_on_later_page_after_restart() -> None:
    listing = respx.get(PALS).respond(json={"data": [], "total_count": 0})
    create = respx.post(PALS).respond(json={"pal_id": "existing"})
    cfg = _voice_persona("voice").providers.tavus
    assert cfg is not None

    async with httpx.AsyncClient() as client:
        args = ("tk", "secret", "callback", "https://host")
        first = TavusAdapter(*args, client=client, default_pal_id="default")
        assert await first._runtime_pal(cfg) == "existing"
        body = json.loads(create.calls.last.request.content)
        name = body["pal_name"]
        respx.get(f"{PALS}/existing").respond(json=body)
        listing.mock(
            side_effect=[
                httpx.Response(
                    200,
                    json={
                        "data": [{"pal_name": name + "-copy", "pal_id": "other"}],
                        "total_count": 2,
                    },
                ),
                httpx.Response(
                    200,
                    json={"data": [{"pal_name": name, "pal_id": "existing"}], "total_count": 2},
                ),
            ]
        )
        restarted = TavusAdapter(*args, client=client, default_pal_id="default")
        assert await restarted._runtime_pal(cfg) == "existing"
        assert await restarted._runtime_pal(cfg) == "existing"

    assert create.call_count == 1
    assert [call.request.url.params["page"] for call in listing.calls] == ["1", "1", "2"]


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(503),
        httpx.Response(200, content=b"broken"),
        httpx.Response(200, json={"data": {}, "total_count": 1}),
        httpx.Response(
            200,
            json={
                "data": [
                    None,
                    {"pal_name": "customer-pal", "pal_id": "foreign"},
                    {"pal_name": "ixylor-persona-runtime-12345678901234567890", "pal_id": "other"},
                ],
                "total_count": 3,
            },
        ),
    ],
)
@respx.mock
async def test_runtime_pal_creates_after_failed_listing_or_no_exact_match(
    response: httpx.Response,
) -> None:
    listing = respx.get(PALS).mock(return_value=response)
    create = respx.post(PALS).respond(json={"pal_id": "new"})
    cfg = _voice_persona("voice").providers.tavus
    assert cfg is not None

    async with httpx.AsyncClient() as client:
        adapter = TavusAdapter("tk", "secret", "callback", "https://host", client=client)
        assert await adapter._runtime_pal(cfg) == "new"

    assert listing.call_count == create.call_count == 1


@respx.mock
async def test_runtime_pal_listing_has_a_page_limit() -> None:
    listing = respx.get(PALS).respond(
        json={"data": [{"pal_name": "customer-pal", "pal_id": "foreign"}], "total_count": 10000}
    )
    respx.post(PALS).respond(json={"pal_id": "new"})
    cfg = _voice_persona("voice").providers.tavus
    assert cfg is not None

    async with httpx.AsyncClient() as client:
        adapter = TavusAdapter("tk", "secret", "callback", "https://host", client=client)
        assert await adapter._runtime_pal(cfg) == "new"

    assert [int(call.request.url.params["page"]) for call in listing.calls] == list(range(1, 51))


@pytest.mark.parametrize("persistent", [False, True])
@respx.mock
async def test_runtime_pal_129th_combination_evicts_least_recently_used(
    persistent: bool, tmp_path: Path
) -> None:
    store = InMemoryStore(tavus_pal_cache_path=tmp_path / "pals.sqlite" if persistent else None)
    listing = respx.get(PALS).respond(json={"data": [], "total_count": 0})
    create = respx.post(PALS).mock(
        side_effect=[httpx.Response(200, json={"pal_id": f"pal-{i}"}) for i in range(129)]
    )

    async def select(adapter: TavusAdapter, i: int) -> str | None:
        cfg = _voice_persona(f"voice-{i}").providers.tavus
        assert cfg is not None
        return await adapter._runtime_pal(cfg)

    async with httpx.AsyncClient() as client:
        adapter = TavusAdapter(
            "tk", "secret", "callback", "https://host", client=client, pal_store=store
        )
        for i in range(128):
            assert await select(adapter, i) == f"pal-{i}"
        assert await select(adapter, 0) == "pal-0"
        assert await select(adapter, 128) == "pal-128"
        assert set((await store.load_tavus_pals()).values()) == {
            f"pal-{i}" for i in range(129) if i != 1
        }
        evicted_body = json.loads(create.calls[1].request.content)
        evicted_name = evicted_body["pal_name"]
        respx.get(f"{PALS}/pal-1").respond(json=evicted_body)
        listing.respond(
            json={"data": [{"pal_name": evicted_name, "pal_id": "pal-1"}], "total_count": 1}
        )
        assert await select(adapter, 1) == "pal-1"

    assert listing.call_count == 130
    assert create.call_count == 129


@pytest.mark.parametrize("active_request", ["pal", "conversation"])
@respx.mock
async def test_runtime_pal_and_conversation_share_start_timeout(active_request: str) -> None:
    persona = Persona.model_validate(
        {
            "name": "runtime",
            **_persona(
                tts={
                    "engine": "cartesia",
                    "external_voice_id": "voice",
                }
            ),
        }
    )
    persona.failover.start_timeout_ms = 50

    entered: list[str] = []
    respx.get(PALS).respond(json={"data": [], "total_count": 0})

    async def pending(request: httpx.Request) -> httpx.Response:
        entered.append(request.url.path)
        await asyncio.Event().wait()
        return httpx.Response(200)

    expected: type[Exception] = TimeoutError
    if active_request == "pal":
        respx.post(PALS).mock(side_effect=pending)
    else:
        respx.post(PALS).respond(json={"pal_id": "new"})
        respx.post(CONVERSATIONS).mock(side_effect=pending)
        expected = AmbiguousStartError
    adapter = TavusAdapter("key", "secret", "callback", "https://host", default_pal_id="default")
    try:
        with pytest.raises(expected):
            await adapter.start(Session("ps_" + "a" * 26, persona, "tavus"), persona)
    finally:
        await adapter.aclose()
    assert entered == ["/v2/pals" if active_request == "pal" else "/v2/conversations"]


@respx.mock
async def test_runtime_pal_refuses_same_name_with_foreign_layers() -> None:
    cfg = _voice_persona("voice").providers.tavus
    assert cfg is not None
    async with httpx.AsyncClient() as client:
        adapter = TavusAdapter("tk", "secret", "callback", "https://host", client=client)
        _, name, _ = adapter._runtime_body(cfg)
        respx.get(PALS).respond(json={"data": [{"pal_name": name, "pal_id": "foreign"}]})
        respx.get(f"{PALS}/foreign").respond(json={"pal_name": name, "layers": {}})
        create = respx.post(PALS).respond(json={"pal_id": "unexpected"})
        with pytest.raises(SessionStartError, match="deployment") as error:
            await adapter._runtime_pal(cfg)
    assert error.value.code == "tavus_pal_foreign" and not create.called
