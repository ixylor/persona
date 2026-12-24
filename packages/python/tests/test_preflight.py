"""Customer endpoint and pre-flight behavior at the HTTP boundary."""

import argparse
import asyncio
import json
import sqlite3
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path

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
from ixylor_persona.cli import _check, kill_all, setup
from ixylor_persona.marker import make_marker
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


@pytest.mark.parametrize("provider", ["anam", "tavus", "explicit-tavus"])
@respx.mock
async def test_setup_protects_hosted_ids_before_requests(
    provider: str, monkeypatch: pytest.MonkeyPatch, setup_dns: None
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    monkeypatch.setenv("PERSONA_PROVIDER_ORDER", "anam,tavus")
    monkeypatch.setenv("PERSONA_BRAIN_MODE", "sdk")
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")
    monkeypatch.setenv("ANAM_LLM_ID", "llm")
    monkeypatch.setenv("TAVUS_PAL_ID", "default")
    monkeypatch.setenv("TAVUS_DEFAULT_FACE_ID", "face")
    configs = {
        "anam": {"avatar_id": "avatar", "voice_id": "voice", "llm_id": "llm"},
        "tavus": {"face_id": "face", "pal_id": "default"},
        "explicit-tavus": {"face_id": "face", "pal_id": "shared"},
    }
    entries: list[dict[str, object]] = [
        {
            "name": "hosted",
            "brain_mode": "provider",
            "failover": {},
            "providers": {provider.split("-")[-1]: configs[provider]},
        }
    ]
    if provider == "explicit-tavus":
        entries.append(
            {
                "name": "sdk",
                "prompt": "prompt",
                "failover": {},
                "providers": {"tavus": configs[provider]},
            }
        )
    respx.get("https://host/persona/health").respond(json={"ok": True})
    with pytest.raises(SystemExit, match="hosted"):
        await setup(
            argparse.Namespace(
                dry_run=False,
                prefix="/persona",
                public_base_url="https://host",
                replace=True,
                personas=entries,
            )
        )
    assert not respx.calls


@pytest.mark.parametrize("cleanup", ["sweep", "cli"])
@respx.mock
async def test_hosted_anam_cleanup_requires_exact_attempt_label(
    cleanup: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.delenv("TAVUS_API_KEY", raising=False)
    sid = "ps_" + "1" * 26
    marker = make_marker(sid, "a" * 12)
    records = {
        "valid": f"ixylor-persona {marker}",
        "incomplete": f"ixylor-persona {make_marker(sid)}",
        "malformed": f"ixylor-persona [[psdk:{sid}.invalid]]",
        "foreign": f"other-app {marker}",
        "legacy": "ixylor-persona",
    }
    respx.get(f"{ANAM}/sessions").respond(
        json={
            "data": [
                {
                    "id": key,
                    "clientLabel": label,
                    "startTime": "2025-01-01T00:00:00Z",
                    "endTime": None,
                    "personaConfig": {"systemPrompt": make_marker(sid)} if key == "legacy" else {},
                }
                for key, label in records.items()
            ],
            "meta": {"next": None, "lastPage": 1},
        }
    )
    respx.get(f"{ANAM}/sessions/concurrency").respond(json={"active": len(records)})
    stops = {key: respx.post(f"{ANAM}/sessions/{key}/stop").respond(200) for key in records}

    if cleanup == "cli":
        assert await kill_all(True) == 0
    else:
        sdk = PersonaServer(
            brain_mode="provider",
            anam_api_key="key",
            clock=lambda: datetime(2026, 1, 1, tzinfo=UTC),
        )
        try:
            await sdk._sweep_orphans()
        finally:
            await sdk._shutdown()
    assert {key for key, route in stops.items() if route.called} == {"valid", "legacy"}


@pytest.mark.parametrize("tavus_first", [False, True])
@pytest.mark.parametrize("provider", ["anam", "tavus"])
@pytest.mark.parametrize("status", [401, 403, 404, 422])
@respx.mock
async def test_id_rejections_are_definite_for_both_providers(
    tavus_first: bool, provider: str, status: int
) -> None:
    lookups()
    url, kind = (
        (f"{ANAM}/avatars/avatar", "avatar")
        if provider == "anam"
        else (f"{TAVUS}/replicas/face", "face")
    )
    respx.get(url).respond(status, json={"message": "private provider value"})
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    create = respx.post(f"{TAVUS}/conversations").respond(500)
    async with running() as sdk:
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(persona(tavus_first=tavus_first))
    suffix = (
        "unauthorized"
        if status in (401, 403)
        else (f"{kind}_not_found" if status == 404 else f"{kind}_invalid")
    )
    assert error.value.code == f"{provider}_{suffix}"
    assert error.value.http_status == 422
    assert "private provider value" not in json.dumps(error.value.to_dict())
    assert not token.called and not create.called


@pytest.mark.parametrize("first_check", ["none", "ids"])
@pytest.mark.parametrize("outcome", ["success", "rejected", "timeout", "cancelled"])
@respx.mock
async def test_runtime_pal_shares_resolution_across_check_levels(
    first_check: str, outcome: str
) -> None:
    lookups()
    respx.get(f"{TAVUS}/pals/runtime").respond(json=PAL)
    respx.get(f"{TAVUS}/pals").respond(json={"data": []})
    entered, release, joined = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def provision(request: httpx.Request) -> httpx.Response:
        entered.set()
        await release.wait()
        if outcome == "timeout":
            raise httpx.ReadTimeout("private timeout")
        if outcome == "rejected":
            return httpx.Response(422, json={"message": "private"})
        return httpx.Response(200, json={"pal_id": "runtime"})

    pal = respx.post(f"{TAVUS}/pals").mock(side_effect=provision)
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/room",
            "meeting_token": "token",
        }
    )
    respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    async with running() as sdk:
        adapter = sdk._adapters["tavus"]
        assert isinstance(adapter, TavusAdapter)
        original = adapter._runtime_pal

        async def join(*args: object, **kwargs: object) -> str:
            if entered.is_set():
                joined.set()
            return await original(*args, **kwargs)  # type: ignore[arg-type]

        adapter._runtime_pal = join  # type: ignore[method-assign]

        async def start(check: str) -> str:
            try:
                grant = await sdk.create_session(
                    persona(runtime=True, tavus_first=check == "none"), check=check
                )  # type: ignore[arg-type]
                return f"{grant.provider}:{','.join(grant.remaining)}"
            except SessionStartError as exc:
                return exc.code

        first = asyncio.create_task(start(first_check))
        await asyncio.wait_for(entered.wait(), 1)
        second = asyncio.create_task(start("ids" if first_check == "none" else "none"))
        await asyncio.wait_for(joined.wait(), 1)
        if outcome == "cancelled":
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
        release.set()
        if outcome == "rejected":
            assert await first == await second == "tavus_pal_invalid"
            assert not token.called
        elif outcome == "timeout":
            # Tavus is unavailable for both: skipped as a fallback, failed over as a primary.
            assert {await first, await second} == {"anam:"}
        elif outcome == "cancelled":
            assert await second == ("anam:tavus" if first_check == "none" else "tavus:anam")
        else:
            assert {await first, await second} == {"anam:tavus", "tavus:anam"}
    assert pal.call_count == 1


@respx.mock
async def test_local_runtime_voice_error_precedes_fallback_outage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("REVIEW_TTS_KEY", raising=False)
    lookups()
    outage = respx.get(f"{TAVUS}/replicas/face").respond(503)
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    draft = persona(runtime=True)
    assert draft.providers.tavus and draft.providers.tavus.tts
    draft.providers.tavus.tts.api_key_env = "REVIEW_TTS_KEY"
    async with running() as sdk:
        with pytest.raises(PersonaConfigError) as error:
            await sdk.create_session(draft)
    assert error.value.field == "providers.tavus.tts.api_key_env"
    assert not outage.called and not token.called


@pytest.mark.parametrize(
    "settings",
    [
        {"voice_id": "voice", "extra": "private" * 20_000},
        {"persona_id": "saved", "llm_id": "llm"},
    ],
)
def test_anam_identity_errors_are_typed_and_bounded(settings: dict[str, str]) -> None:
    with pytest.raises(PersonaConfigError) as error:
        AnamSettings(**settings)  # type: ignore[arg-type]
    assert len(json.dumps(error.value.to_dict())) < 512
    assert "private" not in str(error.value)


@pytest.mark.parametrize("tavus_first", [False, True])
@respx.mock
async def test_saved_anam_keeps_its_prompt_and_only_greets_initially(tavus_first: bool) -> None:
    lookups()
    respx.get(f"{ANAM}/personas/saved").respond(json={})
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/room",
            "meeting_token": "token",
        }
    )
    respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    draft = build_persona(
        prompt="private SDK instructions",
        providers=["tavus", "anam"] if tavus_first else ["anam", "tavus"],
        anam=AnamSettings(persona_id="saved", brain="provider"),
        tavus=TavusSettings(face_id="face"),
    )
    async with running() as sdk:
        grant = await sdk.create_session(draft)
        assert grant.model_dump()["client_config"].get("brain_mode") == (
            "sdk" if tavus_first else "provider"
        )
        if tavus_first:
            app = FastAPI()
            app.include_router(sdk.router)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test"
            ) as http:
                response = await http.post(
                    f"/sessions/{grant.session_id}/failover",
                    headers={"Authorization": f"Bearer {grant.client_token}"},
                    json={"from_provider": "tavus", "reason": "start_failed"},
                )
            assert response.status_code == 200
            config = response.json()["client_config"]
            assert config["brain_mode"] == "provider" and config["greeting"] is False
        config = json.loads(token.calls.last.request.content)["personaConfig"]
        assert "systemPrompt" not in config
        assert config.get("skipGreeting") is (True if tavus_first else None)


@pytest.mark.parametrize("check", ["ids", "strict"])
@respx.mock
async def test_skipped_only_sdk_attempt_needs_no_live_brain_probe(check: str) -> None:
    probed = False

    async def unavailable(ctx: BrainContext) -> AsyncIterator[str]:
        nonlocal probed
        probed = True
        raise RuntimeError("outage")
        yield ""

    lookups()
    respx.get(f"{ANAM}/personas/saved").respond(json={})
    respx.get(f"{TAVUS}/replicas/face").respond(503)
    draft = build_persona(
        prompt="private",
        anam=AnamSettings(persona_id="saved", brain="provider"),
        tavus=TavusSettings(face_id="face"),
    )
    sdk = server(brain=None, brains={"custom": unavailable})
    try:
        report = await sdk.validate_persona(draft, check)  # type: ignore[arg-type]
    finally:
        await sdk._shutdown()
    assert report.providers == ["anam"] and report.primary_llm is None
    assert not probed


@pytest.mark.parametrize("mode", ["sdk", "provider"])
@pytest.mark.parametrize("perception", ["off", "raven-1", "raven-2"])
@pytest.mark.parametrize("check", ["ids", "strict", "none"])
@respx.mock
async def test_explicit_pal_camera_uses_verified_perception(
    mode: str, perception: str, check: str
) -> None:
    lookups()
    details = respx.get(f"{TAVUS}/pals/camera").respond(
        json={"layers": {**PAL["layers"], "perception": {"perception_model": perception}}}
    )
    respx.post(f"{TAVUS}/conversations").respond(json={})  # the strict test-mode probe

    draft = build_persona(
        brain=mode,
        prompt="prompt",
        camera_to_provider=True,
        tavus=TavusSettings(face_id="face", pal_id="camera"),
    )  # type: ignore[arg-type]
    sdk = server()
    try:
        if perception == "off" and check != "none":
            with pytest.raises(SessionStartError) as error:
                await sdk.validate_persona(draft, check)  # type: ignore[arg-type]
            assert error.value.code == "tavus_pal_camera_unavailable"
        else:
            report = await sdk.validate_persona(draft, check)  # type: ignore[arg-type]
            assert report.providers == ["tavus"] and report.camera == "optional"
    finally:
        await sdk._shutdown()
    # "none" trusts the persona: no remote lookup, the camera capability included.
    assert details.called is (check != "none")


@respx.mock
async def test_provider_default_honors_environment_brain_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_MODE", "provider")
    monkeypatch.setenv("PERSONA_BRAIN_ORDER", "anthropic")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "key")
    lookups()
    draft = build_persona(
        prompt="prompt", anam=AnamSettings(avatar_id="avatar", voice_id="voice", brain="sdk")
    )
    sdk = PersonaServer.from_env(
        public_base_url="https://host",
        brain_secret="brain-secret",
        anam_api_key="key",
        anam_llm_id="llm",
        provider_order=["anam"],
    )
    try:
        assert (await sdk.validate_persona(draft)).primary_llm == "anthropic"
    finally:
        await sdk._shutdown()


@pytest.mark.parametrize(
    ("suffix", "body"),
    [
        ("", {"input_mode": "private" * 5_000}),
        (
            "/ps_123/provider-session",
            {"provider": "anam", "provider_session_id": "private" * 2_000},
        ),
    ],
)
async def test_sdk_route_bounds_validation_error_before_authorization(
    suffix: str, body: dict[str, str]
) -> None:
    sdk = server()
    app = FastAPI()
    app.include_router(sdk.router)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as http:
            response = await http.post("/sessions" + suffix, json=body)
        assert response.status_code == 422
        assert len(response.content) < 512 and "private" not in response.text
    finally:
        await sdk._shutdown()


@respx.mock
async def test_custom_brain_accepts_explicit_empty_prompt() -> None:
    lookups()
    respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    draft = build_persona(prompt="", anam=AnamSettings(avatar_id="avatar", voice_id="voice"))
    async with running() as sdk:
        sdk.set_persona(draft)
        assert (await sdk.create_session(draft)).provider == "anam"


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


@pytest.mark.parametrize("status", [408, 429, 500, 503])
@pytest.mark.parametrize("tavus_first", [False, True])
@respx.mock
async def test_outage_skips_only_the_fallback(
    tavus_first: bool, status: int, caplog: pytest.LogCaptureFixture
) -> None:
    lookups()
    primary, fallback = ("tavus", "anam") if tavus_first else ("anam", "tavus")
    url = f"{ANAM}/avatars/avatar" if tavus_first else f"{TAVUS}/replicas/face"
    respx.get(url).respond(status)
    respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/room",
            "meeting_token": "token",
        }
    )
    respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    async with running() as sdk:
        draft = persona(tavus_first=tavus_first)
        report = await sdk.validate_persona(draft)
        assert report.ok and report.providers == [primary]
        assert report.model_dump()["warnings"] == [
            {"provider": fallback, "code": "preflight_unavailable"}
        ]
        grant = await sdk.create_session(draft)
        assert grant.provider == primary and grant.remaining == []
        assert draft.failover.order == [primary, fallback]
    assert any(
        record.message == "preflight.fallback_skipped"
        and record.provider == fallback
        and record.error_class == "HTTPStatusError"
        for record in caplog.records
    )


@pytest.mark.parametrize(
    "variant",
    [
        {"tts": TavusVoice(engine="cartesia", external_voice_id="voice")},
        {"perception": "raven-2"},
        {"turn_taking_patience": "high"},
    ],
)
def test_explicit_tavus_pal_rejects_runtime_settings(variant: dict[str, object]) -> None:
    from ixylor_persona.config import TavusConfig

    with pytest.raises(PersonaConfigError) as settings:
        TavusSettings.model_validate({"face_id": "face", "pal_id": "pal", **variant})
    with pytest.raises(PersonaConfigError) as builder:
        build_persona(
            prompt="prompt",
            tavus=TavusConfig.model_validate(
                {
                    "face_id": "face",
                    "pal_id": "pal",
                    **variant,
                }
            ),
        )
    assert settings.value.field == builder.value.field == "providers.tavus.pal_id"


@respx.mock
async def test_file_persona_with_legacy_pal_settings_warns_only_when_loaded(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    file = tmp_path / "legacy.json"
    file.write_text(
        json.dumps(
            {
                "name": "legacy",
                "prompt": "prompt",
                "failover": {"order": ["tavus"]},
                "providers": {
                    "tavus": {"face_id": "face", "pal_id": "default", "perception": "raven-2"}
                },
            }
        ),
        encoding="utf-8",
    )
    lookups()
    async with running(personas=file) as sdk:
        for _ in range(2):
            assert (await sdk.validate_persona(sdk.personas["legacy"])).ok
    assert [r.message for r in caplog.records].count("persona.tavus_pal_settings_ignored") == 1


@pytest.mark.parametrize("saved", [False, True])
@respx.mock
async def test_provider_anam_uses_customer_resource(saved: bool) -> None:
    resource = "personas/saved" if saved else "llms/hosted"
    lookup = respx.get(f"{ANAM}/{resource}").respond(404)
    respx.get(f"{ANAM}/sessions").respond(json={"data": []})
    respx.get(f"{ANAM}/avatars/avatar").respond(json={})
    respx.get(f"{ANAM}/voices/voice").respond(json={})
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    draft = build_persona(
        brain="provider",
        prompt=None if saved else "Customer prompt",
        anam=AnamSettings(persona_id="saved")
        if saved
        else AnamSettings(
            avatar_id="avatar",
            voice_id="voice",
            llm_id="hosted",
        ),
    )
    sdk = PersonaServer(
        brain_mode="provider", anam_api_key="key", clock=lambda: datetime(2026, 1, 1, tzinfo=UTC)
    )
    app = FastAPI(lifespan=sdk.lifespan)
    app.include_router(sdk.router)
    provider_id = "00000000-0000-0000-0000-000000000001"
    async with sdk.lifespan(app):
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(draft)
        assert error.value.code == ("anam_persona_not_found" if saved else "anam_llm_not_found")
        assert not token.called
        lookup.respond(json={})
        assert (await sdk.validate_persona(draft, "strict")).primary_llm is None
        grant = await sdk.create_session(draft)
        payload = json.loads(token.calls.last.request.content)
        cfg = payload["personaConfig"]
        assert cfg["maxSessionLengthSeconds"] == 900
        if saved:
            assert cfg["personaId"] == "saved"
            assert not {"systemPrompt", "avatarId", "voiceId", "llmId"} & cfg.keys()
        else:
            assert cfg["llmId"] == "hosted" and cfg["systemPrompt"] == "Customer prompt"
        # The provider echoes the token's ownership label with its session record.
        respx.get(f"{ANAM}/sessions/{provider_id}").respond(
            json={"clientLabel": payload["clientLabel"], "personaConfig": cfg}
        )
        stop = respx.post(f"{ANAM}/sessions/{provider_id}/stop").respond(200)
        respx.get(f"{ANAM}/sessions/{provider_id}/transcript").respond(410)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as http:
            headers = {"Authorization": f"Bearer {grant.client_token}"}
            bound = await http.post(
                f"/sessions/{grant.session_id}/provider-session",
                headers=headers,
                json={"provider": "anam", "provider_session_id": provider_id},
            )
            assert bound.status_code == 200
            assert (
                await http.post(f"/sessions/{grant.session_id}/end", headers=headers)
            ).status_code == 200
        assert stop.called
    assert all(call.request.method in {"GET", "POST"} for call in respx.calls)


@respx.mock
async def test_saved_anam_persona_accepts_optional_prompt_avatar_and_voice() -> None:
    saved = respx.get(f"{ANAM}/personas/saved").respond(json={})
    avatar = respx.get(f"{ANAM}/avatars/custom-avatar").respond(json={})
    voice = respx.get(f"{ANAM}/voices/custom-voice").respond(json={})
    respx.get(f"{ANAM}/sessions").respond(json={"data": []})
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    draft = build_persona(
        brain="provider",
        prompt="Not sent to a saved persona",
        greeting="Welcome",
        anam=AnamSettings(
            persona_id="saved",
            avatar_id="custom-avatar",
            voice_id="custom-voice",
            prompt_override="An override",
        ),
    )
    sdk = PersonaServer(brain_mode="provider", anam_api_key="key")
    async with sdk.lifespan(FastAPI()):
        await sdk.create_session(draft)
    config = json.loads(token.calls.last.request.content)["personaConfig"]
    assert {
        key: config[key]
        for key in (
            "personaId",
            "avatarId",
            "voiceId",
            "systemPrompt",
            "initialMessage",
        )
    } == {
        "personaId": "saved",
        "avatarId": "custom-avatar",
        "voiceId": "custom-voice",
        "systemPrompt": "An override",
        "initialMessage": "Welcome",
    }
    assert saved.called and avatar.called and voice.called


@respx.mock
async def test_provider_tavus_uses_customer_pal_without_callback_or_brain() -> None:
    lookup = respx.get(f"{TAVUS}/pals/hosted").respond(404)
    respx.get(f"{TAVUS}/replicas/face").respond(json={"status": "completed"})
    respx.get(f"{TAVUS}/conversations").respond(json={"data": []})
    create = respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/room",
            "meeting_token": "token",
        }
    )
    stop = respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    sdk = PersonaServer(
        brain_mode="provider", tavus_api_key="key", clock=lambda: datetime(2026, 1, 1, tzinfo=UTC)
    )
    draft = build_persona(tavus=TavusSettings(face_id="face", pal_id="hosted"))
    async with sdk.lifespan(FastAPI()):
        with pytest.raises(SessionStartError) as error:
            await sdk.create_session(draft)
        assert error.value.code == "tavus_pal_not_found" and not create.called
        lookup.respond(json={"system_prompt": "customer prompt"})
        grant = await sdk.create_session(draft)
        assert grant.provider == "tavus"
        session = await sdk.store.get(grant.session_id)
        assert session is not None
        body = json.loads(create.calls.last.request.content)
        # The hosted PAL generates replies: only the ownership marker, no SDK placeholder.
        assert body == {
            "pal_id": "hosted",
            "face_id": "face",
            "conversation_name": grant.session_id,
            "conversational_context": make_marker(grant.session_id, session.attempts[-1].key),
            "require_auth": True,
            "max_participants": 2,
            "properties": {
                "max_call_duration": 900,
                "participant_left_timeout": 0,
                "participant_absent_timeout": 60,
            },
        }
    assert stop.called and all(call.request.method in {"GET", "POST"} for call in respx.calls)


@respx.mock
async def test_mixed_brain_mode_allows_sdk_brain_only_after_failover() -> None:
    lookups()
    respx.get(f"{ANAM}/llms/hosted").respond(json={})
    respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/room",
            "meeting_token": "token",
        }
    )
    respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    calls: list[str] = []

    async def sdk_brain(ctx: BrainContext) -> AsyncIterator[str]:
        calls.append(ctx.provider)
        yield "SDK reply"

    async with running(brain=sdk_brain) as sdk:
        draft = build_persona(
            prompt="prompt",
            brain="provider",
            anam=AnamSettings(avatar_id="avatar", voice_id="voice", llm_id="hosted"),
            tavus=TavusSettings(face_id="face", brain="sdk"),
        )
        grant = await sdk.create_session(draft)
        assert grant.provider == "anam" and grant.remaining == ["tavus"]
        app = FastAPI()
        app.include_router(sdk.router)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as http:

            async def ask() -> httpx.Response:
                current = await sdk.store.get(grant.session_id)
                assert current is not None
                return await http.post(
                    "/brain/v1/chat/completions",
                    headers={"Authorization": "Bearer brain-secret"},
                    json={
                        "messages": [
                            {
                                "role": "system",
                                "content": make_marker(grant.session_id, current.attempt_key()),
                            },
                            {"role": "user", "content": "Hello"},
                        ]
                    },
                )

            assert (await ask()).status_code == 403
            switched = await http.post(
                f"/sessions/{grant.session_id}/failover",
                headers={"Authorization": f"Bearer {grant.client_token}"},
                json={"from_provider": "anam", "reason": "start_failed"},
            )
            assert switched.status_code == 200
            assert "SDK reply" in (await ask()).text
    assert calls == ["tavus"]


async def test_provider_check_requires_only_provider_keys(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_MODE", "provider")
    monkeypatch.setenv("PERSONA_PROVIDER_ORDER", "anam")
    monkeypatch.setenv("ANAM_API_KEY", "key")
    for key in ("PERSONA_PUBLIC_BASE_URL", "PERSONA_BRAIN_SECRET", "ANAM_LLM_ID"):
        monkeypatch.delenv(key, raising=False)
    async with httpx.AsyncClient() as http:
        assert (
            await _check(
                argparse.Namespace(public_base_url=None, prefix="/persona", brain=False), http
            )
            == 0
        )
    assert "setup is unnecessary" in capsys.readouterr().out
    sdk = PersonaServer.from_env()
    async with respx.mock:
        respx.get(f"{ANAM}/sessions").respond(json={"data": []})
        async with sdk.lifespan(FastAPI()):
            pass


async def test_provider_setup_skips_registration(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_MODE", "provider")
    await setup(argparse.Namespace(public_base_url=None, personas=None, prefix="/persona"))
    assert "setup is unnecessary" in capsys.readouterr().out


@pytest.mark.parametrize(
    ("expected_field", "anam", "tavus", "prompt"),
    [
        ("providers.anam.llm_id", AnamSettings(avatar_id="a", voice_id="v"), None, "prompt"),
        ("prompt", AnamSettings(avatar_id="a", voice_id="v", llm_id="llm"), None, None),
        ("providers.tavus.pal_id", None, TavusSettings(face_id="face"), None),
    ],
)
async def test_provider_mode_requires_customer_resource_parameters(
    expected_field: str,
    anam: AnamSettings | None,
    tavus: TavusSettings | None,
    prompt: str | None,
) -> None:
    sdk = server(brain_mode="provider")
    draft = build_persona(anam=anam, tavus=tavus, prompt=prompt)
    with pytest.raises(PersonaConfigError) as error:
        await sdk.validate_persona(draft, "none")
    assert error.value.field == expected_field


@respx.mock
async def test_definite_fallback_error_takes_precedence_over_primary_outage() -> None:
    lookups()
    respx.get(f"{ANAM}/avatars/avatar").respond(503)
    respx.get(f"{TAVUS}/pals/default").respond(404)
    with pytest.raises(SessionStartError) as error:
        await server().validate_persona(persona())
    assert (error.value.code, error.value.http_status) == ("tavus_pal_not_found", 422)


@respx.mock
async def test_runtime_pal_background_work_is_cancelled_on_shutdown() -> None:
    lookups()
    entered = asyncio.Event()
    stopped = asyncio.Event()

    async def listing(_request: httpx.Request) -> httpx.Response:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()
        return httpx.Response(200)

    respx.get(f"{TAVUS}/pals").mock(side_effect=listing)
    async with running() as sdk:
        caller = asyncio.create_task(sdk.validate_persona(persona(runtime=True)))
        await entered.wait()
        caller.cancel()
        with pytest.raises(asyncio.CancelledError):
            await caller
        assert not stopped.is_set()
    assert stopped.is_set()


@respx.mock
async def test_runtime_pal_discovery_survives_preflight_timeouts() -> None:
    lookups()
    release_pages = asyncio.Event()
    listing_started = asyncio.Event()
    requested: list[int] = []

    async def page(request: httpx.Request) -> httpx.Response:
        number = int(request.url.params["page"])
        requested.append(number)
        listing_started.set()
        await release_pages.wait()
        return httpx.Response(
            200,
            json={
                "data": [{"pal_name": "shared", "pal_id": f"pal-{number}-{i}"} for i in range(100)],
                "total_count": 1000,
            },
        )

    listing = respx.get(f"{TAVUS}/pals").mock(side_effect=page)
    creation = respx.post(f"{TAVUS}/pals").respond(json={"pal_id": "new"})
    respx.get(f"{TAVUS}/pals/new").respond(json=PAL)
    respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/room",
            "meeting_token": "token",
        }
    )
    respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    async with running(preflight_timeout_seconds=0.02) as sdk:
        draft = persona(runtime=True, tavus_first=True)
        first = asyncio.create_task(sdk.create_session(draft))
        await listing_started.wait()
        second = asyncio.create_task(sdk.create_session(draft))
        for result in await asyncio.gather(first, second, return_exceptions=True):
            assert isinstance(result, SessionStartError)
            assert (result.code, result.http_status) == ("preflight_unavailable", 503)
        release_pages.set()
        sdk._preflight._timeout = 2
        assert (await sdk.create_session(draft)).provider == "tavus"
    assert [int(call.request.url.params["page"]) for call in listing.calls] == list(range(1, 11))
    assert requested == list(range(1, 11))
    assert creation.call_count == 1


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
        await server().validate_persona(
            persona(tavus_first=code == "preflight_unavailable" and url.startswith(TAVUS)),
            check="strict",
        )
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
        await server().validate_persona(persona(runtime=True, tavus_first=True))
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


@pytest.mark.parametrize("status", [401, 403])
@respx.mock
async def test_strict_probe_and_runtime_pal_report_rejected_tavus_key(status: int) -> None:
    lookups()
    respx.post(f"{TAVUS}/conversations").respond(status)
    sdk = server()
    try:
        with pytest.raises(SessionStartError) as error:
            await sdk.validate_persona(persona(), "strict")
        assert error.value.code == "tavus_unauthorized"
        respx.get(f"{TAVUS}/pals").respond(json={"data": []})
        respx.post(f"{TAVUS}/pals").respond(status, json={"message": "private"})
        with pytest.raises(SessionStartError) as error:
            await sdk.validate_persona(persona(runtime=True))
        assert error.value.code == "tavus_unauthorized"
        assert "private" not in json.dumps(error.value.to_dict())
    finally:
        await sdk._shutdown()


@respx.mock
async def test_anam_prompt_override_replaces_persona_prompt_for_hosted_llm() -> None:
    lookups()
    respx.get(f"{ANAM}/llms/hosted").respond(json={})
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    draft = build_persona(
        prompt="private SDK instructions",
        providers=["anam"],
        anam=AnamSettings(
            avatar_id="avatar",
            voice_id="voice",
            llm_id="hosted",
            brain="provider",
            prompt_override="Hosted instructions",
        ),
    )
    async with running() as sdk:
        grant = await sdk.create_session(draft)
    assert grant.client_config.brain_mode == "provider"
    config = json.loads(token.calls.last.request.content)["personaConfig"]
    assert config["systemPrompt"] == "Hosted instructions"


async def test_anam_prompt_override_requires_provider_mode() -> None:
    draft = build_persona(
        prompt="prompt",
        anam=AnamSettings(avatar_id="avatar", voice_id="voice", prompt_override="hosted"),
    )
    sdk = server()
    try:
        with pytest.raises(PersonaConfigError) as error:
            await sdk.validate_persona(draft, "none")
    finally:
        await sdk._shutdown()
    assert error.value.field == "providers.anam.prompt_override"


def test_required_camera_rejects_an_order_with_anam() -> None:
    with pytest.raises(PersonaConfigError) as error:
        build_persona(
            prompt="prompt",
            camera="required",
            providers=["tavus", "anam"],
            anam=AnamSettings(avatar_id="avatar", voice_id="voice"),
            tavus=TavusSettings(face_id="face", perception="raven-2"),
        )
    assert error.value.field == "camera"


@pytest.mark.parametrize(
    ("camera", "alias", "expected"),
    [
        (None, False, "off"),
        (None, True, "optional"),
        ("optional", False, "optional"),
        ("required", False, "required"),
        ("required", True, "required"),
    ],
)
@respx.mock
async def test_grant_carries_camera_requirement_and_legacy_flag(
    camera: str | None, alias: bool, expected: str
) -> None:
    lookups()
    respx.get(f"{TAVUS}/pals").respond(json={"data": []})
    respx.post(f"{TAVUS}/pals").respond(json={"pal_id": "runtime"})
    respx.get(f"{TAVUS}/pals/runtime").respond(json=PAL)
    respx.post(f"{TAVUS}/conversations").respond(
        json={
            "conversation_id": "c1",
            "conversation_url": "https://daily/room",
            "meeting_token": "t",
        }
    )
    respx.post(f"{TAVUS}/conversations/c1/end").respond(200)
    draft = build_persona(
        prompt="prompt",
        camera=camera,  # type: ignore[arg-type]
        camera_to_provider=alias,
        providers=["tavus"],
        tavus=TavusSettings(face_id="face", perception="raven-2"),
    )
    assert draft.camera == expected
    async with running() as sdk:
        assert (await sdk.validate_persona(draft)).camera == expected
        config = (await sdk.create_session(draft)).model_dump(mode="json")["client_config"]
    assert config["camera"] == expected
    assert config["camera_to_provider"] is (expected != "off")
    assert config["brain_mode"] == "sdk"


@respx.mock
async def test_optional_camera_is_off_once_tavus_is_skipped() -> None:
    lookups()
    respx.get(f"{TAVUS}/replicas/face").respond(503)
    token = respx.post(f"{ANAM}/auth/session-token").respond(json={"sessionToken": "token"})
    draft = build_persona(
        prompt="prompt",
        camera="optional",
        anam=AnamSettings(avatar_id="avatar", voice_id="voice"),
        tavus=TavusSettings(face_id="face", perception="raven-2"),
    )
    async with running() as sdk:
        report = await sdk.validate_persona(draft)
        grant = await sdk.create_session(draft)
    assert draft.camera == "optional" and report.camera == "off"
    assert grant.client_config.camera == "off" and not grant.client_config.camera_to_provider
    assert token.called


def test_camera_off_conflicts_with_the_legacy_flag() -> None:
    with pytest.raises(PersonaConfigError) as error:
        build_persona(
            prompt="prompt",
            camera="off",
            camera_to_provider=True,
            tavus=TavusSettings(face_id="face", perception="raven-2"),
        )
    assert error.value.field == "input.camera"
