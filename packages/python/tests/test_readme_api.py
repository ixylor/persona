"""Keep the app-builder reference aligned with the public Python API."""

import inspect
import re
from collections.abc import Callable
from dataclasses import fields
from pathlib import Path

import httpx
import pytest
from pydantic import BaseModel
from pydantic_core import PydanticUndefined

from ixylor_persona import (
    AnamSettings,
    IdleSettings,
    PersonaConfigError,
    PersonaServer,
    RunningSession,
    SessionGrant,
    SessionStartError,
    TavusSettings,
    TavusVoice,
    ValidationReport,
    build_persona,
    load_personas,
)
from ixylor_persona.brains import FallbackBrain
from ixylor_persona.config import AnamDataRetention, AnamDirectorNotes, VoiceDetection, VoiceSource
from ixylor_persona.models import _AnamCredentials, _ClientConfig, _TavusCredentials

_README = Path(__file__).parents[1] / "README.md"
_CELL = re.compile(r"(?<!\\)\|")


def _section(section: str) -> str:
    content = _README.read_text(encoding="utf-8").split(f"### {section}\n", 1)[1]
    return content.split("\n### ", 1)[0]


def _rows(section: str) -> dict[str, list[str]]:
    rows: dict[str, list[str]] = {}
    for line in _section(section).splitlines():
        if line.startswith("| `"):
            cells = [cell.strip() for cell in _CELL.split(line)[1:-1]]
            rows[cells[0].split("`", 2)[1]] = cells
    return rows


def _documented_names(section: str) -> set[str]:
    return set(_rows(section))


def _default(value: object) -> str:
    if value is inspect.Parameter.empty or value is PydanticUndefined:
        return "Required"
    if inspect.isroutine(value):
        module = getattr(value, "__module__", "") or ""
        name = value.__name__
        return f"`{name}`" if module.startswith("ixylor_persona") else f"`{module}.{name}`"
    return f"`{value!r}`"


_CALLABLES: tuple[tuple[str, Callable[..., object]], ...] = (
    ("`PersonaServer(...)`", PersonaServer.__init__),
    ("`PersonaServer.from_env(...)`", PersonaServer.from_env),
    ("`load_personas(...)`", load_personas),
    ("`build_persona(...) → Persona`", build_persona),
    ("`await server.create_session(...) → SessionGrant`", PersonaServer.create_session),
    ("`await server.end_session(...)`", PersonaServer.end_session),
    ("`await server.say(...)`", PersonaServer.say),
    ("`await server.validate_persona(...) → ValidationReport`", PersonaServer.validate_persona),
    ("`SessionStartError`", SessionStartError.__init__),
    ("`PersonaConfigError`", PersonaConfigError.__init__),
)
_MODELS: tuple[tuple[str, type[BaseModel]], ...] = (
    ("`AnamSettings`", AnamSettings),
    ("`IdleSettings`", IdleSettings),
    ("`VoiceSource`", VoiceSource),
    ("`VoiceDetection`", VoiceDetection),
    ("`AnamDirectorNotes`", AnamDirectorNotes),
    ("`AnamDataRetention`", AnamDataRetention),
    ("`TavusSettings`", TavusSettings),
    ("`TavusVoice`", TavusVoice),
    ("`SessionGrant`", SessionGrant),
    ("`ValidationReport`", ValidationReport),
    ("Anam grant credentials", _AnamCredentials),
    ("Tavus grant credentials", _TavusCredentials),
    ("Grant client configuration", _ClientConfig),
)


@pytest.mark.parametrize(("section", "function"), _CALLABLES)
def test_readme_lists_public_callable_parameters_and_defaults(
    section: str, function: Callable[..., object]
) -> None:
    parameters = {
        name: param
        for name, param in inspect.signature(function).parameters.items()
        if name not in {"self", "cls"}
    }
    expected = {
        f"**{name}" if param.kind is inspect.Parameter.VAR_KEYWORD else name: (
            "Empty" if param.kind is inspect.Parameter.VAR_KEYWORD else _default(param.default)
        )
        for name, param in parameters.items()
    }
    rows = _rows(section)
    assert set(expected) == set(rows), section
    assert {name: rows[name][2] for name in rows} == expected, section


@pytest.mark.parametrize(("section", "model"), _MODELS)
def test_readme_lists_public_model_fields_and_defaults(
    section: str, model: type[BaseModel]
) -> None:
    rows = _rows(section)
    assert set(model.model_fields) == set(rows), section
    for name, field in model.model_fields.items():
        if field.default_factory is not None:
            expected = f"`{getattr(field.default_factory, '__name__', '')}()`"
        else:
            expected = _default(field.default)
        assert rows[name][2] == expected, (section, name)


def test_readme_lists_running_session_fields() -> None:
    assert _documented_names("`RunningSession`") == {f.name for f in fields(RunningSession)}


def test_readme_lists_every_brain_option_with_its_default() -> None:
    parameters = inspect.signature(FallbackBrain.__init__).parameters
    expected = {
        name: _default(param.default)
        for name, param in parameters.items()
        if param.kind is inspect.Parameter.KEYWORD_ONLY
    }
    rows = _rows("`brain_options` keys")
    assert {name: cells[2] for name, cells in rows.items()} == expected


def test_readme_lists_every_public_server_operation() -> None:
    methods = {
        name
        for name, value in vars(PersonaServer).items()
        if not name.startswith("_") and callable(getattr(value, "__func__", value))
    }
    assert _documented_names("`PersonaServer` operations") == methods | {
        "router",
        "personas",
        "store",
    }


def _start_example() -> str:
    text = _README.read_text(encoding="utf-8").split("## Add a Start endpoint\n", 1)[1]
    return text.split("```python\n", 1)[1].split("\n```", 1)[0]


@pytest.mark.parametrize("authorized", [True, False])
async def test_readme_start_endpoint_bounds_invalid_input(
    authorized: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    for key, value in {
        "APP_SESSION_TOKEN": "app-token",
        "PERSONA_PUBLIC_BASE_URL": "https://host",
        "PERSONA_BRAIN_SECRET": "brain-secret",
        "ANAM_API_KEY": "anam-key",
        "ANAM_LLM_ID": "llm",
    }.items():
        monkeypatch.setenv(key, value)
    for key in ("TAVUS_API_KEY", "PERSONA_BRAIN_ORDER", "PERSONA_BRAIN_MODE"):
        monkeypatch.delenv(key, raising=False)
    namespace: dict[str, object] = {"__name__": "readme_example"}
    exec(compile(_start_example(), "README.md", "exec"), namespace)  # noqa: S102 - own docs
    server = namespace["server"]
    assert isinstance(server, PersonaServer)
    headers = {"Authorization": "Bearer app-token"} if authorized else {}
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=namespace["app"]),  # type: ignore[arg-type]
            base_url="http://test",
        ) as http:
            response = await http.post(
                "/api/avatar/start", json={"input_mode": "private" * 15_000}, headers=headers
            )
    finally:
        await server._shutdown()
    assert response.status_code == (422 if authorized else 401)
    assert len(response.content) < 512 and "private" not in response.text
