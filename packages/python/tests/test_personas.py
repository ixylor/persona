"""Persona files, runtime registration, and request-time loading."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Awaitable
from pathlib import Path

import pytest
from fastapi import FastAPI
from test_cost_safety import server_fixture
from test_server import client, create

from ixylor_persona import BrainContext, Persona, PersonaServer, load_personas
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
    assert server.personas["demo"] is added
    replacement = server.set_persona({**persona_data, "name": "demo", "prompt": "New"})
    assert server.personas["demo"] is replacement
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


def test_constructor_requires_persona_without_loader() -> None:
    with pytest.raises(ValueError, match="at least one persona"):
        PersonaServer(brain=_brain, public_base_url="https://host", brain_secret="secret")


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
    app = FastAPI()
    app.include_router(server.router, prefix="/persona")
    async with server.lifespan(app), client(app) as http:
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

    if failure == "timeout":
        wait_for = asyncio.wait_for

        async def expire(awaitable: Awaitable[object], timeout: float) -> object:
            assert timeout == 10
            return await wait_for(awaitable, 0)

        monkeypatch.setattr("ixylor_persona.server.asyncio.wait_for", expire)
    app, server, _, _ = server_fixture(persona_loader=loader)
    async with client(app) as http:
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
    async with server.lifespan(app), client(app) as http:
        first = await create(http)
        replaced = server.set_persona(original.model_copy(update={"prompt": "New prompt"}))
        second = await create(http)
        assert server.remove_persona("coach")
        missing = await http.post("/persona/sessions", json={"persona": "coach"})
        assert missing.status_code == 404

        for grant, expected in ((first, original), (second, replaced)):
            session = await server.store.get(str(grant["session_id"]))
            assert session is not None
            assert session.persona is expected
