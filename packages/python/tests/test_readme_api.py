"""Keep the app-builder reference aligned with the public Python API."""

import inspect
from pathlib import Path

from ixylor_persona import (
    AnamSettings,
    PersonaConfigError,
    PersonaServer,
    SessionGrant,
    SessionStartError,
    TavusSettings,
    TavusVoice,
    ValidationReport,
    build_persona,
)

_README = Path(__file__).parents[1] / "README.md"


def _documented_names(section: str) -> set[str]:
    content = _README.read_text(encoding="utf-8").split(f"### {section}\n", 1)[1]
    content = content.split("\n### ", 1)[0]
    return {line.split("`", 2)[1] for line in content.splitlines() if line.startswith("| `")}


def test_readme_lists_public_callable_parameters() -> None:
    for section, function in (
        ("`PersonaServer(...)`", PersonaServer.__init__),
        ("`PersonaServer.from_env(...)`", PersonaServer.from_env),
        ("`build_persona(...) → Persona`", build_persona),
        ("`await server.create_session(...) → SessionGrant`", PersonaServer.create_session),
        ("`await server.validate_persona(...) → ValidationReport`", PersonaServer.validate_persona),
        ("`SessionStartError`", SessionStartError.__init__),
        ("`PersonaConfigError`", PersonaConfigError.__init__),
    ):
        expected = {
            f"**{name}" if param.kind is inspect.Parameter.VAR_KEYWORD else name
            for name, param in inspect.signature(function).parameters.items()
            if name not in {"self", "cls"}
        }
        assert expected == _documented_names(section), section


def test_readme_lists_public_model_fields() -> None:
    for section, model in (
        ("`AnamSettings`", AnamSettings),
        ("`TavusSettings`", TavusSettings),
        ("`TavusVoice`", TavusVoice),
        ("`SessionGrant`", SessionGrant),
        ("`ValidationReport`", ValidationReport),
    ):
        assert set(model.model_fields) == _documented_names(section), section
