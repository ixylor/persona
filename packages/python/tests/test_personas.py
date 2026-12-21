"""Persona files, runtime registration, and request-time loading."""

from __future__ import annotations

import asyncio
import json
import warnings
from argparse import Namespace
from collections.abc import AsyncIterator, Awaitable
from pathlib import Path

import httpx
import pytest
import respx
from fastapi import FastAPI
from test_cost_safety import server_fixture
from test_server import client, create

from ixylor_persona import BrainContext, Persona, PersonaServer, load_personas
from ixylor_persona.cli import setup
from ixylor_persona.config import VoiceSource
from ixylor_persona.testing import FakeProviderAdapter


@pytest.fixture
def persona_data() -> dict[str, object]:
    return load_personas(Path(__file__).parent / "personas")[0].model_dump()


def test_load_json_directory(tmp_path: Path, persona_data: dict[str, object]) -> None:
    (tmp_path / "coach.json").write_text(json.dumps(persona_data), encoding="utf-8")
    (tmp_path / "notes.txt").write_text("ignored", encoding="utf-8")
    assert [p.name for p in load_personas(str(tmp_path))] == ["coach"]


@pytest.mark.parametrize("suffix", [".json", ".yaml", ".yml"])
def test_load_list_file(tmp_path: Path, persona_data: dict[str, object], suffix: str) -> None:
    file = tmp_path / f"personas{suffix}"
    # JSON syntax is also valid YAML.
    file.write_text(json.dumps([persona_data, {**persona_data, "name": "demo"}]), encoding="utf-8")
    assert [p.name for p in load_personas(file)] == ["coach", "demo"]


def test_load_mixed_directory_in_filename_order(
    tmp_path: Path, persona_data: dict[str, object]
) -> None:
    for filename in ("c.json", "a.yml", "b.yaml"):
        data = {**persona_data, "name": filename[0]}
        (tmp_path / filename).write_text(json.dumps(data), encoding="utf-8")
    assert [p.name for p in load_personas(tmp_path)] == ["a", "b", "c"]


def test_unknown_suffix_names_file(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match=r"coach\.txt: unsupported persona file suffix"):
        load_personas(tmp_path / "coach.txt")


@pytest.mark.parametrize("suffix", [".json", ".yaml"])
def test_malformed_persona_file_names_file(tmp_path: Path, suffix: str) -> None:
    file = tmp_path / f"coach{suffix}"
    file.write_text("[", encoding="utf-8")
    with pytest.raises(ValueError, match=rf"{file.name}:"):
        load_personas(file)


@pytest.mark.parametrize("is_list", [False, True])
def test_invalid_persona_file_names_location(
    tmp_path: Path, persona_data: dict[str, object], is_list: bool
) -> None:
    file = tmp_path / "coach.json"
    invalid = {**persona_data, "prompt": None}
    file.write_text(json.dumps([persona_data, invalid] if is_list else invalid), encoding="utf-8")
    index = r"\[1\]" if is_list else ""
    with pytest.raises(ValueError, match=rf"(?s)coach\.json{index}:.*prompt"):
        load_personas(file)


def test_load_sequence_of_models_and_mappings(persona_data: dict[str, object]) -> None:
    coach = Persona.model_validate(persona_data)
    personas = load_personas((coach, {**persona_data, "name": "demo"}))
    assert personas[0] is coach
    assert personas[1].name == "demo"


def test_invalid_mapping_names_index_and_field(persona_data: dict[str, object]) -> None:
    with pytest.raises(ValueError, match=r"(?s)personas\[1\]:.*prompt"):
        load_personas((persona_data, {**persona_data, "prompt": None}))


def test_duplicate_names_across_json_and_yaml(
    tmp_path: Path, persona_data: dict[str, object]
) -> None:
    for filename in ("a.json", "b.yaml"):
        (tmp_path / filename).write_text(json.dumps(persona_data), encoding="utf-8")
    with pytest.raises(ValueError, match="duplicate persona coach"):
        load_personas(tmp_path)


def test_set_replace_and_remove_persona(persona_data: dict[str, object]) -> None:
    _, server, _, _ = server_fixture()
    added = server.set_persona({**persona_data, "name": "demo"})
    assert server.personas["demo"] == added and server.personas["demo"] is not added
    replacement = server.set_persona({**persona_data, "name": "demo", "prompt": "New"})
    assert server.personas["demo"] == replacement and server.personas["demo"] is not replacement
    assert replacement.prompt == "New"
    assert server.remove_persona("demo")
    assert not server.remove_persona("demo")


def test_set_persona_warns_on_declared_voice_mismatch(persona_data: dict[str, object]) -> None:
    _, server, _, _ = server_fixture()
    persona = Persona.model_validate(persona_data)
    assert persona.providers.anam is not None
    persona.providers.anam.voice_source = VoiceSource(vendor="elevenlabs", voice_id="different")
    with pytest.warns(UserWarning, match="voice will change on failover"):
        server.set_persona(persona)


async def _brain(ctx: BrainContext) -> AsyncIterator[str]:
    yield ctx.persona.prompt


@pytest.fixture
def inherited_order(persona_data: dict[str, object]) -> dict[str, object]:
    return {**persona_data, "failover": {}}


def test_load_personas_uses_registry_order(inherited_order: dict[str, object]) -> None:
    persona = Persona.model_validate(inherited_order)
    assert load_personas([persona])[0].failover.order == ["anam", "tavus"]
    assert persona.failover.order is None


def test_inherited_order_requires_a_provider_block(inherited_order: dict[str, object]) -> None:
    with pytest.raises(ValueError, match=r"providers:.*at least one"):
        Persona.model_validate({**inherited_order, "providers": {}})


def test_inherited_order_skips_missing_persona_block(inherited_order: dict[str, object]) -> None:
    persona = Persona.model_validate(inherited_order)
    persona.providers.tavus = None
    assert load_personas([persona], provider_order=["tavus", "anam"])[0].failover.order == ["anam"]


async def test_server_default_skips_provider_without_key(
    inherited_order: dict[str, object],
) -> None:
    server = PersonaServer(
        personas=[inherited_order],
        brain=_brain,
        public_base_url="https://host",
        brain_secret="secret",
        anam_api_key="key",
        anam_llm_id="llm",
    )
    async with server.lifespan(FastAPI()):
        assert server.personas["coach"].failover.order == ["anam"]


def test_empty_inherited_order_names_file_and_index(
    tmp_path: Path, inherited_order: dict[str, object]
) -> None:
    file = tmp_path / "coach.json"
    persona = Persona.model_validate(inherited_order)
    persona.name = "other"
    persona.providers.anam = None
    file.write_text(json.dumps([inherited_order, persona.model_dump()]), encoding="utf-8")
    with pytest.raises(ValueError, match=r"coach\.json\[1\]: failover\.order: none .*\(anam\)"):
        load_personas(file, available={"anam"})


def test_explicit_order_is_not_filtered(persona_data: dict[str, object]) -> None:
    with pytest.raises(ValueError, match="failover.order: missing server key for tavus"):
        load_personas([persona_data], available={"anam"})


def test_explicit_order_overrides_server_default(persona_data: dict[str, object]) -> None:
    assert load_personas([persona_data], provider_order=["tavus"])[0].failover.order == [
        "anam",
        "tavus",
    ]


@pytest.mark.parametrize(
    ("order", "message"),
    [
        ([], r"expected 1\.\.3 unique providers"),
        (["anam", "tavus", "anam", "tavus"], r"expected 1\.\.3 unique providers"),
        (["anam", "anam"], r"expected 1\.\.3 unique providers"),
        (["foo"], "unknown provider 'foo'"),
        (["tavus"], r"tavus is not configured \(set TAVUS_API_KEY\)"),
        ("anam", r"expected 1\.\.3 unique providers"),
    ],
)
def test_server_rejects_invalid_default_order(order: list[str] | str, message: str) -> None:
    with pytest.raises(ValueError, match=f"provider_order: {message}"):
        PersonaServer(
            brain=_brain,
            public_base_url="https://host",
            brain_secret="secret",
            anam_api_key="key",
            provider_order=order,
        )


@pytest.mark.parametrize(
    "order", [{"anam"}, frozenset({"anam"}), {"anam": True}, "anam", 1, ["anam", []], [1]]
)
def test_server_rejects_provider_order_with_invalid_types(order: object) -> None:
    with pytest.raises(ValueError, match=r"provider_order: .*sequence|provider_order: .*string"):
        PersonaServer(
            brain=_brain,
            public_base_url="https://host",
            brain_secret="secret",
            anam_api_key="key",
            provider_order=order,  # type: ignore[arg-type] - exercise incorrect caller input
        )


@pytest.mark.parametrize(
    ("env_order", "override", "expected"),
    [
        (" tavus , anam ", {}, ["tavus", "anam"]),
        ("tavus,", {"provider_order": None}, ["anam", "tavus"]),
    ],
)
def test_from_env_resolves_order(
    monkeypatch: pytest.MonkeyPatch,
    inherited_order: dict[str, object],
    env_order: str,
    override: dict[str, object],
    expected: list[str],
) -> None:
    monkeypatch.setenv("PERSONA_PUBLIC_BASE_URL", "https://host")
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")
    monkeypatch.setenv("PERSONA_PROVIDER_ORDER", env_order)
    server = PersonaServer.from_env(
        brain=_brain,
        personas=[inherited_order],
        adapters={"anam": FakeProviderAdapter("anam"), "tavus": FakeProviderAdapter("tavus")},
        **override,
    )
    assert server.personas["coach"].failover.order == expected


@pytest.mark.parametrize("value", ["", "tavus, ,anam", "tavus,"])
def test_from_env_rejects_empty_provider_order_entries(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("PERSONA_PUBLIC_BASE_URL", "https://host")
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")
    monkeypatch.setenv("PERSONA_PROVIDER_ORDER", value)
    with pytest.raises(ValueError, match="provider_order: empty entry"):
        PersonaServer.from_env(brain=_brain)


def test_set_persona_resolves_default_order(inherited_order: dict[str, object]) -> None:
    _, server, _, _ = server_fixture(provider_order=["tavus", "anam"])
    registered = server.set_persona({**inherited_order, "name": "runtime"})
    assert registered.failover.order == ["tavus", "anam"]


@pytest.mark.parametrize("inherits_order", [False, True])
async def test_live_session_keeps_original_persona_after_reregistration(
    persona_data: dict[str, object], inherits_order: bool
) -> None:
    app, server, tavus, _ = server_fixture()
    persona = Persona.model_validate(persona_data)
    if inherits_order:
        persona.failover.order = None
    server.set_persona(persona)

    async with server.lifespan(app), client(app, lifespan=False) as http:
        grant = await create(http)
        assert grant["remaining"] == ["tavus"]

        persona.failover.order = None
        persona.input.camera_to_provider = True
        persona.providers.tavus = None
        assert server.set_persona(persona).failover.order == ["anam"]

        response = await http.post(
            f"/persona/sessions/{grant['session_id']}/failover",
            json={"from_provider": "anam", "reason": "stall"},
        )
        assert response.status_code == 200
        replacement = response.json()
        assert replacement["provider"] == "tavus"
        assert replacement["client_config"]["camera_to_provider"] is False
    assert tavus.stopped == set(tavus.started)


async def test_loader_grant_uses_effective_order(inherited_order: dict[str, object]) -> None:
    async def loader(name: str) -> dict[str, object]:
        assert name == "coach"
        return inherited_order

    anam = FakeProviderAdapter("anam")
    tavus = FakeProviderAdapter("tavus")
    server = PersonaServer(
        brain=_brain,
        public_base_url="https://host",
        brain_secret="secret",
        persona_loader=loader,
        provider_order=["tavus", "anam"],
        adapters={"anam": anam, "tavus": tavus},
    )
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with server.lifespan(app), client(app, lifespan=False) as http:
        grant = await create(http)
        assert grant["provider"] == "tavus"
        assert grant["remaining"] == ["anam"]
    assert not anam.started
    assert tavus.stopped == set(tavus.started)


def test_camera_policy_checks_effective_order(inherited_order: dict[str, object]) -> None:
    providers = dict(inherited_order["providers"])  # type: ignore[call-overload]
    providers["tavus"] = {"face_id": "f1"}  # deployment PAL: perception must be configured
    data = {**inherited_order, "providers": providers, "input": {"camera_to_provider": True}}
    assert load_personas([data], available={"anam"})[0].failover.order == ["anam"]
    with pytest.raises(ValueError, match=r"input.camera_to_provider requires tavus.perception"):
        load_personas([data])


def test_required_camera_checks_effective_order(inherited_order: dict[str, object]) -> None:
    data = {**inherited_order, "input": {"camera": "required"}}
    assert load_personas([data], available={"tavus"})[0].camera == "required"
    with pytest.raises(ValueError, match=r"camera: required needs every provider"):
        load_personas([data])


def test_inherited_order_skips_voice_parity_for_excluded_provider(
    inherited_order: dict[str, object],
) -> None:
    persona = Persona.model_validate(inherited_order)
    assert persona.providers.anam is not None
    persona.providers.anam.voice_source = VoiceSource(vendor="cartesia", voice_id="different")

    with warnings.catch_warnings(record=True) as emitted:
        warnings.simplefilter("always")
        assert load_personas([persona], available={"anam"})[0].failover.order == ["anam"]

    assert not emitted


@pytest.mark.parametrize("env_order", [None, "tavus,anam"])
@pytest.mark.usefixtures("setup_dns")
async def test_setup_filters_inherited_order_by_api_keys(
    tmp_path: Path,
    inherited_order: dict[str, object],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    env_order: str | None,
) -> None:
    persona = Persona.model_validate(inherited_order)
    assert persona.providers.tavus is not None
    persona.providers.tavus.pal_id = None
    persona.providers.tavus.tts.api_key_env = "TEST_PRIVATE_TAVUS_VOICE_KEY"
    persona.input.camera_to_provider = True
    file = tmp_path / "coach.json"
    file.write_text(persona.model_dump_json(), encoding="utf-8")
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.delenv("ANAM_LLM_ID", raising=False)
    monkeypatch.delenv("TAVUS_API_KEY", raising=False)
    monkeypatch.delenv("TEST_PRIVATE_TAVUS_VOICE_KEY", raising=False)
    if env_order is None:
        monkeypatch.delenv("PERSONA_PROVIDER_ORDER", raising=False)
    else:
        monkeypatch.setenv("PERSONA_PROVIDER_ORDER", env_order)

    with respx.mock as router:
        router.get("https://host/persona/health").respond(json={"ok": True})
        anam = router.post("https://api.anam.ai/v1/llms").mock(
            return_value=httpx.Response(200, json={"id": "llm"})
        )
        await setup(
            Namespace(
                personas=file, public_base_url="https://host", prefix="/persona", dry_run=False
            )
        )

    assert anam.call_count == 1
    assert capsys.readouterr().out == "ANAM_LLM_ID=llm\n"


async def test_setup_uses_environment_order(
    tmp_path: Path,
    inherited_order: dict[str, object],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    file = tmp_path / "coach.json"
    file.write_text(json.dumps(inherited_order), encoding="utf-8")
    monkeypatch.setenv("PERSONA_PROVIDER_ORDER", " tavus ")
    monkeypatch.delenv("TAVUS_API_KEY", raising=False)
    monkeypatch.delenv("ANAM_LLM_ID", raising=False)
    await setup(
        Namespace(personas=file, public_base_url="https://host", prefix="/persona", dry_run=True)
    )
    output = capsys.readouterr().out
    assert "coach PAL_ID=p1 kept (in the persona file; pass --replace to update it)\n" in output
    assert '"pal_name": "ixylor-persona-deployment"' in output


@pytest.mark.parametrize(
    ("keys", "error"),
    [
        ({}, "missing server key for anam"),
        ({"anam_api_key": "key"}, "anam_llm_id missing"),
        ({"tavus_api_key": "key"}, r"providers\.tavus\.pal_id missing"),
    ],
)
async def test_set_persona_rejects_missing_provider_configuration(
    keys: dict[str, str], error: str, persona_data: dict[str, object]
) -> None:
    async def loader(name: str) -> None:
        return None

    server = PersonaServer(
        brain=_brain,
        public_base_url="https://host",
        brain_secret="secret",
        tavus_callback_secret="callback",
        persona_loader=loader,
        **keys,
    )
    persona = Persona.model_validate(persona_data)
    if "anam_api_key" in keys:
        persona.failover.order = ["anam"]
    if "tavus_api_key" in keys:
        persona.failover.order = ["tavus"]
        assert persona.providers.tavus is not None
        persona.providers.tavus.pal_id = None
    try:
        with pytest.raises(ValueError, match=error):
            server.set_persona(persona)
        assert server.personas == {}
    finally:
        await server._shutdown()


def test_constructor_allows_an_empty_persona_registry() -> None:
    server = PersonaServer(brain=_brain, public_base_url="https://host", brain_secret="secret")
    assert not server.personas


async def test_persona_loader_caches_valid_result(persona_data: dict[str, object]) -> None:
    calls: list[str] = []

    async def loader(name: str) -> dict[str, object]:
        calls.append(name)
        return persona_data

    server = PersonaServer(
        brain=_brain,
        public_base_url="https://host",
        brain_secret="secret",
        persona_loader=loader,
        adapters={"anam": FakeProviderAdapter("anam"), "tavus": FakeProviderAdapter("tavus")},
    )
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    async with server.lifespan(app), client(app, lifespan=False) as http:
        first, second = await create(http), await create(http)
        assert first["persona"] == second["persona"] == "coach"
        assert calls == ["coach"]
        assert server.personas["coach"].prompt == persona_data["prompt"]


async def test_persona_loader_miss_returns_existing_not_found() -> None:
    async def loader(name: str) -> None:
        assert name == "missing"

    app, server, _, _ = server_fixture(persona_loader=loader)
    async with client(app) as http:
        response = await http.post("/persona/sessions", json={"persona": "missing"})
    assert response.status_code == 404
    assert response.json() == {"detail": {"error": "persona_not_found"}}
    assert "missing" not in server.personas


@pytest.mark.parametrize("failure", ["raises", "invalid", "wrong-name", "timeout"])
async def test_persona_loader_failure_is_logged_and_unavailable(
    failure: str,
    persona_data: dict[str, object],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    secret = "private-loader-data"

    async def loader(name: str) -> dict[str, object]:
        if failure == "raises":
            raise RuntimeError(secret)
        if failure == "invalid":
            return {"name": secret}
        return persona_data

    wait_for = asyncio.wait_for

    async def expire(awaitable: Awaitable[object], timeout: float) -> object:
        assert timeout == 10
        return await wait_for(awaitable, 0)

    app, server, _, _ = server_fixture(persona_loader=loader)
    async with client(app) as http:
        with monkeypatch.context() as patch:
            if failure == "timeout":
                patch.setattr(asyncio, "wait_for", expire)
            response = await http.post("/persona/sessions", json={"persona": "missing"})
    assert response.status_code == 503
    assert response.json() == {"error": "persona_unavailable"}
    assert "persona.loader.failed" in caplog.text
    assert secret not in caplog.text
    assert "missing" not in server.personas
    assert await server.store.list_active() == []


async def test_live_session_keeps_persona_after_replace_and_remove() -> None:
    app, server, _, _ = server_fixture()
    original = server.personas["coach"]
    async with server.lifespan(app), client(app, lifespan=False) as http:
        first = await create(http)
        replaced = server.set_persona(original.model_copy(update={"prompt": "New prompt"}))
        second = await create(http)
        assert server.remove_persona("coach")
        missing = await http.post("/persona/sessions", json={"persona": "coach"})
        assert missing.status_code == 404

        for grant, expected in ((first, original), (second, replaced)):
            session = await server.store.get(str(grant["session_id"]))
            assert session is not None
            assert session.persona == expected and session.persona is not expected
