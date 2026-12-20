"""Customer endpoint and pre-flight behavior at the HTTP boundary."""

import argparse
import asyncio
import json
import sqlite3
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

import httpx
import pytest
import respx
from fastapi import FastAPI

from ixylor_persona import (
    AnamSettings,
    BrainContext,
    InMemoryStore,
    Persona,
    PersonaConfigError,
    PersonaServer,
    SessionStartError,
    TavusSettings,
    TavusVoice,
    build_persona,
)
from ixylor_persona.cli import setup
from ixylor_persona.models import Session
from ixylor_persona.providers.tavus import TavusAdapter

ANAM = "https://api.anam.ai/v1"
TAVUS = "https://tavusapi.com/v2"
PAL = {"layers": {"llm": {"base_url": "https://host/persona/brain/v1"}}}


async def brain(ctx: BrainContext) -> AsyncIterator[str]:
    yield "OK"


def server(**kwargs: object) -> PersonaServer:
    configuration: dict[str, object] = {
        "brain": brain,
        "public_base_url": "https://host",
        "clock": lambda: datetime(2026, 1, 1, tzinfo=UTC),
    }
    configuration.update(kwargs)
    return PersonaServer(
        brain_secret="brain-secret",
        anam_api_key="anam-key",
        anam_llm_id="llm",
        tavus_api_key="tavus-key",
        tavus_pal_id="default",
        tavus_callback_secret="callback",
        **configuration,  # type: ignore[arg-type]
    )


@asynccontextmanager
async def running(**kwargs: object) -> AsyncIterator[PersonaServer]:
    respx.get(f"{ANAM}/sessions").respond(json={"data": []})
    respx.get(f"{TAVUS}/conversations").respond(json={"data": []})
    sdk = server(**kwargs)
    async with sdk.lifespan(FastAPI()):
        yield sdk


def persona(*, runtime: bool = False, tavus_first: bool = False) -> Persona:
    return build_persona(
        prompt="Private prompt",
        providers=["tavus", "anam"] if tavus_first else ["anam", "tavus"],
        anam=AnamSettings(avatar_id="avatar", voice_id="voice", language="en"),
        tavus=TavusSettings(
            face_id="face",
            tts=TavusVoice(engine="cartesia", external_voice_id="custom") if runtime else None,
        ),
    )


def lookups() -> None:
    for resource in ("avatars/avatar", "voices/voice"):
        respx.get(f"{ANAM}/{resource}").respond(json={})
    respx.get(f"{TAVUS}/replicas/face").respond(json={"status": "completed"})
    respx.get(f"{ANAM}/llms/llm").respond(json={"urls": [{"url": "https://host/persona/brain"}]})
    respx.get(f"{TAVUS}/pals/default").respond(json=PAL)


def test_builder_reports_field_without_echoing_input() -> None:
    with pytest.raises(PersonaConfigError) as error:
        build_persona(prompt="Private prompt", providers=["tavus"])
    assert error.value.code == "invalid_persona"
    assert error.value.field == "providers.tavus"
    assert "Private prompt" not in str(error.value)


@respx.mock
async def test_invalid_fallback_blocks_primary() -> None:
    lookups()
    respx.get(f"{TAVUS}/replicas/face").respond(400)
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running() as sdk:
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(persona())
    assert error.value.to_dict()["error"] == "tavus_face_not_found"
    assert (error.value.provider, error.value.field, error.value.http_status) == (
        "tavus",
        "providers.tavus.face_id",
        422,
    )
    assert not token.called


@respx.mock
async def test_validate_caches_ids_and_grant_serializes_without_inputs() -> None:
    lookups()
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running() as sdk:
        draft = persona()
        report = await sdk.validate_persona(draft)
        assert report.providers == ["anam", "tavus"]
        grant = (await sdk.create_session(draft, metadata={"private": "data"})).model_dump(
            mode="json"
        )
    assert grant["provider"] == "anam" and grant["remaining"] == ["tavus"]
    assert len(grant["client_token"]) >= 32
    assert "Private prompt" not in json.dumps(grant)
    assert json.loads(token.calls.last.request.content)["personaConfig"]["languageCode"] == "en"
    assert all(
        route.call_count == 1
        for route in respx.routes
        if route.pattern
        and "sessions" not in str(route.pattern)
        and "conversations" not in str(route.pattern)
    )


@respx.mock
async def test_strict_only_creates_free_tavus_test_before_primary_token() -> None:
    lookups()
    test = respx.post(f"{TAVUS}/conversations").respond(json={"status": "ended"})
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running() as sdk:
        await sdk.create_session(persona(), check="strict")
    body = json.loads(test.calls.last.request.content)
    assert body["test_mode"] is True and body["face_id"] == "face" and body["pal_id"] == "default"
    assert token.called


@pytest.mark.parametrize(
    "payload", [{"private": [float("inf")]}, ["private"], {"secret": "x" * 8192}]
)
async def test_create_rejects_bad_metadata_without_echo(payload: object) -> None:
    with pytest.raises(SessionStartError) as error:
        await server().create_session(persona(), metadata=payload, check="none")  # type: ignore[arg-type]
    assert error.value.field == "metadata"
    assert "private" not in str(error.value.to_dict())


@respx.mock
async def test_cancelling_runtime_pal_lookup_releases_server_reservation() -> None:
    entered = asyncio.Event()

    async def listing(request: httpx.Request) -> httpx.Response:
        entered.set()
        await asyncio.Future[None]()
        return httpx.Response(200)

    respx.get(f"{TAVUS}/pals").mock(side_effect=listing)
    respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running(max_concurrent_sessions=1) as sdk:
        task = asyncio.create_task(
            sdk.create_session(persona(runtime=True, tavus_first=True), check="none")
        )
        await entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert (await sdk.create_session(persona(), check="none")).provider == "anam"


@respx.mock
async def test_unverified_runtime_pal_outage_blocks_anam() -> None:
    lookups()
    respx.get(f"{TAVUS}/pals").respond(json={"data": []})
    respx.post(f"{TAVUS}/pals").respond(503)
    respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running() as sdk:
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(persona(runtime=True, tavus_first=True))
    assert error.value.code == "preflight_unavailable"


@respx.mock
async def test_runtime_pal_provisioning_reduces_browser_start_budget() -> None:
    now = datetime(2026, 12, 20, tzinfo=UTC)

    def listing(request: httpx.Request) -> httpx.Response:
        nonlocal now
        now += timedelta(seconds=2, milliseconds=250)
        return httpx.Response(200, json={"data": []})

    respx.get(f"{TAVUS}/pals").mock(side_effect=listing)
    respx.post(f"{TAVUS}/pals").respond(json={"pal_id": "owned"})
    respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "test",
            "conversation_url": "https://host/room",
            "meeting_token": "token",
        }
    )
    respx.post(f"{TAVUS}/conversations/test/end").respond(200)
    async with running(clock=lambda: now) as sdk:
        grant = await sdk.create_session(persona(runtime=True, tavus_first=True), check="none")
    assert grant.model_dump()["client_config"]["start_timeout_ms"] == 12_750
    assert grant.max_session_seconds == 897


@pytest.mark.parametrize("provider", ["anam", "tavus"])
@respx.mock
async def test_setup_refuses_foreign_resource(
    provider: str, monkeypatch: pytest.MonkeyPatch, setup_dns: None
) -> None:
    monkeypatch.setenv(f"{provider.upper()}_API_KEY", "key")
    monkeypatch.setenv("PERSONA_PROVIDER_ORDER", provider)
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")
    monkeypatch.setenv("TAVUS_DEFAULT_FACE_ID", "face")
    monkeypatch.setenv("ANAM_LLM_ID" if provider == "anam" else "TAVUS_PAL_ID", "foreign")
    respx.get("https://host/persona/health").respond(json={"ok": True})
    url = f"{ANAM}/llms/foreign" if provider == "anam" else f"{TAVUS}/pals/foreign"
    respx.get(url).respond(json={"name": "another app"})
    update = respx.request("PUT" if provider == "anam" else "PATCH", url).respond(200)
    with pytest.raises(SystemExit, match="foreign"):
        await setup(
            argparse.Namespace(
                dry_run=False,
                prefix="/persona",
                public_base_url="https://host",
                replace=True,
                personas=None,
            )
        )
    assert not update.called


@pytest.mark.parametrize(
    ("url", "status", "body", "code", "http_status"),
    [
        (f"{ANAM}/avatars/avatar", 404, {}, "anam_avatar_not_found", 422),
        (f"{ANAM}/voices/voice", 404, {}, "anam_voice_not_found", 422),
        (f"{ANAM}/llms/llm", 404, {}, "anam_llm_not_found", 422),
        (f"{TAVUS}/replicas/face", 200, {"status": "training"}, "tavus_face_not_ready", 422),
        (f"{TAVUS}/replicas/face", 200, {}, "preflight_unavailable", 503),
        (f"{TAVUS}/pals/default", 404, {}, "tavus_pal_not_found", 422),
        (f"{ANAM}/avatars/avatar", 503, {"message": "private"}, "preflight_unavailable", 503),
        (f"{TAVUS}/conversations", 422, {}, "tavus_combination_invalid", 422),
    ],
)
@respx.mock
async def test_preflight_classifies_provider_rejections(
    url: str, status: int, body: dict[str, object], code: str, http_status: int
) -> None:
    lookups()
    test = respx.post(f"{TAVUS}/conversations").respond(json={"status": "ended"})
    if url.endswith("/conversations"):
        test.respond(status, json=body)
    else:
        respx.get(url).respond(status, json=body)
    with pytest.raises(SessionStartError) as error:
        await server().validate_persona(persona(), check="strict")
    assert error.value.code == code and error.value.http_status == http_status
    assert "private" not in str(error.value)


@pytest.mark.parametrize("failure", [False, True])
@respx.mock
async def test_strict_brain_probes_primary_and_caches_success(failure: bool) -> None:
    lookups()
    respx.post(f"{TAVUS}/conversations").respond(json={"status": "ended"})
    texts: list[str] = []
    closed: list[bool] = []

    async def primary(ctx: BrainContext) -> AsyncIterator[str]:
        texts.append(ctx.persona.prompt + " " + ctx.messages[-1]["content"])
        try:
            if not failure:
                yield ctx.messages[-1]["content"]
        finally:
            closed.append(True)

    async def fallback(ctx: BrainContext) -> AsyncIterator[str]:
        pytest.fail("Pre-flight must probe only the primary")
        yield "unreachable"

    sdk = server(brain=None, brains={"first": primary, "second": fallback})
    draft = persona()
    if failure:
        with pytest.raises(SessionStartError, match="first") as error:
            await sdk.validate_persona(draft, check="strict")
        assert error.value.code == "brain_unavailable"
    else:
        for _ in range(2):
            assert (await sdk.validate_persona(draft, check="strict")).primary_llm == "first"
    assert texts == ["Respond with one word. Reply only with OK."] and closed == [True]


@respx.mock
async def test_expired_resource_cache_rechecks_ids_with_injected_clock() -> None:
    lookups()
    now = datetime(2026, 12, 20, tzinfo=UTC)
    sdk = server(clock=lambda: now)
    await sdk.validate_persona(persona())
    now += timedelta(minutes=10)
    respx.get(f"{ANAM}/avatars/avatar").respond(404)
    with pytest.raises(SessionStartError) as error:
        await sdk.validate_persona(persona())
    assert error.value.code == "anam_avatar_not_found"


@respx.mock
async def test_timed_out_preflight_releases_capacity() -> None:
    lookups()
    respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running(preflight_timeout_seconds=1e-9, max_concurrent_sessions=1) as sdk:
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(persona())
        assert error.value.code == "preflight_unavailable"
        assert (await sdk.create_session(persona(), check="none")).provider == "anam"


@respx.mock
async def test_customer_user_limit_applies_before_preflight() -> None:
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    draft = persona()
    async with running(max_sessions_per_user=1) as sdk:
        grant = await sdk.create_session(draft, check="none", user_id="customer")
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(draft, user_id="customer")
        assert error.value.code == "user_session_limit"
        assert grant.session_id and token.call_count == 1


@pytest.mark.parametrize(
    ("kwargs", "field"),
    [
        ({"user_id": ""}, "user_id"),
        ({"input_mode": "wrong"}, "input_mode"),
        ({"check": "wrong"}, "check"),
    ],
)
async def test_invalid_session_inputs_report_the_field(kwargs: dict[str, str], field: str) -> None:
    with pytest.raises(SessionStartError) as error:
        await server().create_session(persona(), **kwargs)  # type: ignore[arg-type]
    assert error.value.field == field


@pytest.mark.parametrize("lookup_seconds", [0, 1])
@respx.mock
async def test_runtime_failover_uses_absolute_deadline_after_lookup(lookup_seconds: int) -> None:
    now = datetime(2026, 12, 20, tzinfo=UTC)

    def listing(request: httpx.Request) -> httpx.Response:
        nonlocal now
        now += timedelta(seconds=lookup_seconds)
        return httpx.Response(200, json={"data": []})

    lookups()
    respx.get(f"{TAVUS}/pals").mock(side_effect=listing)
    respx.post(f"{TAVUS}/pals").respond(json={"pal_id": "runtime"})
    conversation = respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://host/room",
            "meeting_token": "token",
        }
    )
    respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running(clock=lambda: now) as sdk:
        grant = await sdk.create_session(persona(runtime=True), check="none")
        now += timedelta(seconds=884.1)
        app = FastAPI()
        app.include_router(sdk.router)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as http:
            response = await http.post(
                f"/sessions/{grant.session_id}/failover",
                json={"from_provider": "anam", "reason": "start_failed"},
                headers={"Authorization": f"Bearer {grant.client_token}"},
            )
        if lookup_seconds:
            assert response.status_code == 409
            assert (
                response.json()["detail"]["error"] == "deadline_reached" and not conversation.called
            )
        else:
            assert response.status_code == 200 and response.json()["max_session_seconds"] == 15
            assert (
                json.loads(conversation.calls.last.request.content)["properties"][
                    "max_call_duration"
                ]
                == 15
            )


@respx.mock
async def test_runtime_pal_requires_https_before_registration() -> None:
    lookups()
    registration = respx.post(f"{TAVUS}/pals").respond(json={"pal_id": "unexpected"})
    with pytest.raises(SessionStartError) as error:
        await server(public_base_url="http://host").validate_persona(
            persona(runtime=True), "strict"
        )
    assert error.value.field == "public_base_url" and not registration.called


@respx.mock
async def test_strict_checks_the_runtime_voice_pal() -> None:
    lookups()
    respx.get(f"{TAVUS}/pals/runtime").respond(json=PAL)
    respx.get(f"{TAVUS}/pals").respond(json={"data": []})
    registered = respx.post(f"{TAVUS}/pals").respond(json={"pal_id": "runtime"})
    probe = respx.post(f"{TAVUS}/conversations").respond(json={"status": "ended"})
    await server().validate_persona(persona(runtime=True), "strict")
    assert (
        json.loads(registered.calls.last.request.content)["layers"]["tts"]["external_voice_id"]
        == "custom"
    )
    assert json.loads(probe.calls.last.request.content) == {
        "face_id": "face",
        "pal_id": "runtime",
        "test_mode": True,
    }


@pytest.mark.parametrize(
    ("kind", "remote_id", "explicit"),
    [
        ("anam_llm", "llms/llm", False),
        ("tavus_pal", "pals/default", False),
        ("tavus_pal", "pals/explicit", True),
    ],
)
@pytest.mark.parametrize("entry", ["customer", "route"])
@respx.mock
async def test_foreign_resource_is_rejected_before_credentials(
    kind: str, remote_id: str, explicit: bool, entry: str
) -> None:
    lookups()
    respx.get(f"{ANAM if kind == 'anam_llm' else TAVUS}/{remote_id}").respond(
        json={"owner": "other-app"}
    )
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    conversation = respx.post(f"{TAVUS}/conversations").respond(500)
    async with running() as sdk:
        draft = persona(tavus_first=True)
        if explicit:
            assert draft.providers.tavus is not None
            draft.providers.tavus.pal_id = "explicit"
        if entry == "customer":
            with pytest.raises(SessionStartError) as error:
                await sdk.create_session(draft)
            assert error.value.code == kind + "_foreign"
        else:
            sdk.set_persona(draft)
            app = FastAPI()
            app.include_router(sdk.router)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test"
            ) as http:
                response = await http.post("/sessions", json={"persona": draft.name})
            assert response.status_code == 422 and response.json()["error"] == kind + "_foreign"
    assert not token.called and not conversation.called


@pytest.mark.parametrize("failure", [httpx.ReadError, httpx.DecodingError])
@respx.mock
async def test_dispatched_failure_holds_budget_until_reconciled(
    failure: type[httpx.RequestError],
) -> None:
    lookups()
    respx.post(f"{TAVUS}/conversations").mock(side_effect=failure("response failure"))
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running(max_concurrent_sessions=1) as sdk:
        with pytest.raises(SessionStartError):
            await sdk.create_session(persona(tavus_first=True))
        (session,) = await sdk.store.list_active()
        (attempt,) = session.attempts
        assert (session.status, session.needs_cleanup, attempt.stop_state) == (
            "ended",
            True,
            "pending",
        )
        with pytest.raises(SessionStartError) as blocked:
            await sdk.create_session(persona())
        assert blocked.value.code == "budget_exceeded"
        assert not token.called


@pytest.mark.parametrize("failover", [False, True])
@respx.mock
async def test_store_failure_after_create_compensates_tavus(failover: bool) -> None:
    lookups()
    events: list[str] = []

    def stop(request: httpx.Request) -> httpx.Response:
        events.append("stop")
        return httpx.Response(200)

    def start_anam(request: httpx.Request) -> httpx.Response:
        events.append("anam")
        return httpx.Response(200, json={"sessionToken": "token"})

    respx.post(f"{ANAM}/auth/session-token").mock(side_effect=start_anam)
    respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "created",
            "conversation_url": "https://room",
            "meeting_token": "token",
        }
    )
    respx.post(f"{TAVUS}/conversations/created/end").mock(side_effect=stop)
    async with running() as sdk:
        grant = await sdk.create_session(persona()) if failover else None
        update = sdk.store.update
        failed = False

        async def fail_once(session: Session) -> None:
            nonlocal failed
            if not failed and session.attempts[-1].provider_session_id == "created":
                failed = True
                raise OSError("write unavailable")
            await update(session)

        sdk.store.update = fail_once  # type: ignore[method-assign]
        if grant:
            app = FastAPI()
            app.include_router(sdk.router)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test"
            ) as http:
                response = await http.post(
                    f"/sessions/{grant.session_id}/failover",
                    headers={"Authorization": f"Bearer {grant.client_token}"},
                    json={"from_provider": "anam", "reason": "start_failed"},
                )
            assert response.status_code in (502, 503)
            assert events == ["anam", "stop"]
        else:
            with pytest.raises(SessionStartError):
                await sdk.create_session(persona(tavus_first=True))
            assert events == ["stop"]
        assert failed


@respx.mock
async def test_mutated_persona_is_revalidated_and_registration_is_copied() -> None:
    lookups()
    conversation = respx.post(f"{TAVUS}/conversations").respond(500)
    async with running() as sdk:
        draft = persona(tavus_first=True)
        registered = sdk.set_persona(draft)
        registered.max_session_seconds = 99999
        assert sdk.personas[draft.name].max_session_seconds == 900
        corrupted = sdk.personas[draft.name]
        corrupted.max_session_seconds = 99999
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(corrupted)
        app = FastAPI()
        app.include_router(sdk.router)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as http:
            response = await http.post("/sessions", json={"persona": draft.name})
        assert response.status_code == 422 and response.json() == error.value.to_dict()
    assert not conversation.called


@pytest.mark.parametrize("name", ["first", "second"])
@respx.mock
async def test_ids_validates_each_effective_brain_entry(name: str) -> None:
    lookups()
    entries: dict[str, object] = {"first": brain, "second": brain}
    entries[name] = None
    with pytest.raises(SessionStartError) as error:
        await server(brain=None, brains=entries).validate_persona(persona())
    assert error.value.code == "brain_unavailable"
    assert error.value.details == [{"llm": name}]


@respx.mock
async def test_default_preflight_checks_cold_runtime_fallback_before_primary() -> None:
    lookups()
    respx.get(f"{TAVUS}/pals").respond(json={"data": []})
    provisioning = respx.post(f"{TAVUS}/pals").respond(422)
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running() as sdk:
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(persona(runtime=True))
    assert error.value.code == "tavus_pal_invalid"
    assert provisioning.called and not token.called


@pytest.mark.parametrize(
    "settings",
    [
        lambda: AnamSettings(avatar_id="", voice_id="voice"),
        lambda: TavusSettings(face_id="face", tts={"engine": "cartesia", "external_voice_id": ""}),
        lambda: TavusVoice(engine="cartesia", external_voice_id=""),
    ],
)
def test_public_settings_raise_the_sdk_config_error(settings: Callable[[], object]) -> None:
    with pytest.raises(PersonaConfigError) as error:
        settings()
    assert isinstance(error.value, SessionStartError)
    assert error.value.code == "invalid_persona"


@pytest.mark.parametrize("failure", ["read", "write"])
@respx.mock
async def test_cache_storage_failure_is_typed_and_releases_admission(failure: str) -> None:
    class FailedCache(InMemoryStore):
        async def load_tavus_pals(self) -> dict[str, str]:
            if failure == "read":
                raise sqlite3.OperationalError("private path")
            return {}

        async def save_tavus_pal(self, digest: str, pal_id: str) -> None:
            raise sqlite3.OperationalError("private path")

    lookups()
    respx.get(f"{TAVUS}/pals/runtime").respond(json=PAL)
    respx.get(f"{TAVUS}/pals").respond(json={"data": []})
    respx.post(f"{TAVUS}/pals").respond(json={"pal_id": "runtime"})
    respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    async with running(store=FailedCache(), max_concurrent_sessions=1) as sdk:
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(persona(runtime=True), check="strict")
        assert error.value.code == "tavus_pal_cache_unavailable"
        assert "private path" not in json.dumps(error.value.to_dict())
        assert (await sdk.create_session(persona())).provider == "anam"


async def test_long_brain_names_cannot_expand_public_error() -> None:
    draft = persona()
    draft.brain.order = ["a" * 20_000]
    with pytest.raises(SessionStartError) as error:
        await server().validate_persona(draft)
    assert error.value.code == "invalid_persona"
    assert len(json.dumps(error.value.to_dict())) < 1024


@pytest.mark.parametrize("during", ["preflight", "dispatch"])
@respx.mock
async def test_sdk_route_cancels_creation_on_http_disconnect(during: str) -> None:
    lookups()
    waiting, cancelled, response_sent = asyncio.Event(), asyncio.Event(), asyncio.Event()
    posted: list[object] = []

    async def paused(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            posted.append(json.loads(request.content))
        waiting.set()
        try:
            await response_sent.wait()
        finally:
            cancelled.set()
        return httpx.Response(200, json={"status": "completed"})

    if during == "preflight":
        respx.get(f"{TAVUS}/replicas/face").mock(side_effect=paused)
        conversation = respx.post(f"{TAVUS}/conversations").respond(500)
    else:
        conversation = respx.post(f"{TAVUS}/conversations").mock(side_effect=paused)
    async with running() as sdk:
        draft = sdk.set_persona(persona(tavus_first=True))
        app = FastAPI()
        app.include_router(sdk.router)
        sent_request = False

        async def receive() -> dict[str, object]:
            nonlocal sent_request
            if not sent_request:
                sent_request = True
                return {
                    "type": "http.request",
                    "body": json.dumps({"persona": draft.name}).encode(),
                }
            await waiting.wait()
            asyncio.get_running_loop().call_soon(response_sent.set)
            return {"type": "http.disconnect"}

        async def send(message: dict[str, object]) -> None:
            pass

        await asyncio.wait_for(
            app(
                {
                    "type": "http",
                    "method": "POST",
                    "path": "/sessions",
                    "root_path": "",
                    "scheme": "http",
                    "query_string": b"",
                    "headers": [(b"content-type", b"application/json")],
                },
                receive,
                send,
            ),
            timeout=1,
        )
        assert cancelled.is_set()
        active = await sdk.store.list_active()
        if during == "preflight":
            assert not active and not conversation.called
        else:
            assert posted and len(active) == 1 and active[0].needs_cleanup


@respx.mock
async def test_cached_runtime_pal_with_sdk_markers_but_wrong_deployment_is_rejected() -> None:
    lookups()
    now = datetime(2026, 1, 1, tzinfo=UTC)
    store = InMemoryStore(clock=lambda: now)
    draft = persona(runtime=True, tavus_first=True)
    cfg = draft.providers.tavus
    assert cfg is not None
    billable = respx.post(f"{TAVUS}/conversations").respond(500)
    async with running(store=store, clock=lambda: now) as sdk:
        adapter = sdk._adapters["tavus"]
        assert isinstance(adapter, TavusAdapter)
        digest, name, _ = adapter._runtime_body(cfg)
        await store.save_tavus_pal(digest, "changed")
        lookup = respx.get(f"{TAVUS}/pals/changed").respond(
            json={
                "pal_name": name,
                "layers": {
                    "llm": {
                        "base_url": "https://host/other/brain/v1",
                        "model": "ixylor-persona-brain",
                    }
                },
            }
        )
        for _ in range(2):
            with pytest.raises(SessionStartError) as error:
                await sdk.create_session(draft)
            assert error.value.code == "tavus_pal_foreign"
    assert lookup.call_count == 2 and not billable.called


@respx.mock
async def test_cold_runtime_fallback_uses_the_pal_verified_before_primary() -> None:
    lookups()
    respx.get(f"{TAVUS}/pals/runtime").respond(json=PAL)
    respx.get(f"{TAVUS}/pals").respond(json={"data": []})
    pal = respx.post(f"{TAVUS}/pals").respond(json={"pal_id": "runtime"})
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    conversation = respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/room",
            "meeting_token": "token",
        }
    )
    respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    now = datetime(2026, 1, 1, tzinfo=UTC)
    async with running(clock=lambda: now) as sdk:
        grant = await sdk.create_session(persona(runtime=True))
        assert pal.called and token.called and not conversation.called
        now += timedelta(minutes=11)
        app = FastAPI()
        app.include_router(sdk.router)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as http:
            response = await http.post(
                f"/sessions/{grant.session_id}/failover",
                headers={"Authorization": f"Bearer {grant.client_token}"},
                json={"from_provider": "anam", "reason": "start_failed"},
            )
        assert response.status_code == 200
    assert (
        pal.call_count == 1
        and json.loads(conversation.calls.last.request.content)["pal_id"] == "runtime"
    )


@respx.mock
async def test_environment_brain_rejects_whitespace_after_startup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "   ")
    lookups()
    sdk = server(brain=None, brains={"anthropic": brain})
    sdk._env_brain = True
    with pytest.raises(SessionStartError) as error:
        await sdk.validate_persona(persona())
    assert error.value.code == "brain_unavailable"
    assert error.value.details == [{"llm": "anthropic"}]


def test_public_error_serialization_bounds_identifiers_and_details() -> None:
    long = "x" * 20_000
    error = SessionStartError("invalid_persona", long, field=long, details=[{"id": long}] * 20)
    assert len(json.dumps(error.to_dict())) < 2048


@respx.mock
async def test_unbounded_provider_pal_id_is_rejected_before_lookup() -> None:
    lookups()
    respx.get(f"{TAVUS}/pals").respond(json={"data": []})
    identifier = "sensitive-id" * 2_000
    respx.post(f"{TAVUS}/pals").respond(json={"pal_id": identifier})
    lookup = respx.get(f"{TAVUS}/pals/{identifier}").respond(json=PAL)
    with pytest.raises(SessionStartError) as error:
        await server().validate_persona(persona(runtime=True))
    assert error.value.code == "preflight_unavailable"
    assert "sensitive-id" not in json.dumps(error.value.to_dict())
    assert not lookup.called


@respx.mock
async def test_active_tavus_session_still_consumes_budget_past_store_ttl() -> None:
    lookups()
    start = respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/room",
            "meeting_token": "token",
        }
    )
    stop = respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    now = datetime(2026, 1, 1, tzinfo=UTC)
    store = InMemoryStore(ttl_seconds=60, clock=lambda: now)
    async with running(clock=lambda: now, store=store, max_concurrent_sessions=1) as sdk:
        grant = await sdk.create_session(persona(tavus_first=True))
        now += timedelta(seconds=61)
        assert await store.get(grant.session_id) is not None
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(persona(tavus_first=True))
        assert error.value.code == "budget_exceeded"
        assert start.call_count == 1 and not stop.called
    assert stop.called


@respx.mock
async def test_loader_returning_mutated_model_gets_the_same_error_as_customer_api() -> None:
    draft = persona()
    draft.max_session_seconds = 99_999

    async def load(name: str) -> Persona:
        assert name == draft.name
        return draft

    async with running(persona_loader=load) as sdk:
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(draft)
        app = FastAPI()
        app.include_router(sdk.router)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as http:
            response = await http.post("/sessions", json={"persona": draft.name})
        assert response.status_code == 422 and response.json() == error.value.to_dict()
        assert draft.name not in sdk.personas
