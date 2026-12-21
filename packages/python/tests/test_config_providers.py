"""Configuration and REST adapter behavior."""

from pathlib import Path
from typing import get_type_hints

import httpx
import pytest
from pydantic import ValidationError

from ixylor_persona.config import Persona, env_settings, load_personas
from ixylor_persona.models import Session
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.base import ProviderAdapter
from ixylor_persona.providers.tavus import TavusAdapter

FIXTURES = Path(__file__).parent / "personas"


def test_provider_adapter_start_type_hints_are_resolvable() -> None:
    assert get_type_hints(ProviderAdapter.start) == {
        "session": Session,
        "persona": Persona,
        "return": dict[str, str],
    }


def persona_data() -> dict[str, object]:
    """Small valid persona mapping."""
    return load_personas(FIXTURES)[0].model_dump()


def test_valid_yaml_loads() -> None:
    assert load_personas(FIXTURES)[0].name == "coach"


@pytest.mark.parametrize(
    "change,field",
    [
        ({"failover": {"order": []}}, "failover.order"),
        ({"failover": {"order": ["anam", "anam"]}}, "failover.order"),
        ({"failover": {"order": ["tavus"], "return_to_primary": True}}, "return_to_primary"),
        (
            {
                "input": {"camera_to_provider": True},
                "failover": {"order": ["tavus"]},
                "providers": {"tavus": {"face_id": "f1"}},
            },
            "camera_to_provider",
        ),
        ({"input": {"camera": "required"}}, "camera"),
        ({"input": {"camera": "off", "camera_to_provider": True}}, "input.camera"),
        ({"name": "Bad Name"}, "name"),
    ],
)
def test_validation_rejects_field(change: dict[str, object], field: str) -> None:
    data = persona_data()
    data.update(change)
    with pytest.raises(ValidationError, match=field):
        Persona.model_validate(data)


def test_fish_tts_rejected() -> None:
    data = persona_data()
    data["providers"]["tavus"]["tts"]["engine"] = "fish"  # type: ignore[index]
    with pytest.raises(ValidationError, match="tts.engine"):
        Persona.model_validate(data)


def test_missing_server_key_rejected() -> None:
    with pytest.raises(ValueError, match="failover.order"):
        load_personas(FIXTURES, available={"anam"})


def test_voice_mismatch_warns() -> None:
    data = persona_data()
    data["providers"]["anam"]["voice_source"] = {"provider": "elevenlabs", "voice_id": "a"}  # type: ignore[index]
    with pytest.warns(UserWarning, match="voice will change on failover"):
        load_personas([Persona.model_validate(data)])


def test_env_settings_load(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "brain")
    monkeypatch.setenv("ANAM_API_KEY", "anam")
    assert env_settings()["brain_secret"] == "brain"
    assert env_settings()["anam_api_key"] == "anam"


def test_order_requires_provider_block() -> None:
    data = persona_data()
    data["providers"]["tavus"] = None  # type: ignore[index]
    with pytest.raises(ValidationError, match="providers.tavus"):
        Persona.model_validate(data)


@pytest.mark.parametrize(
    "status,kind",
    [(429, "failover"), (503, "failover"), (400, "config"), (401, "config"), (422, "config")],
)
def test_anam_error_classification(status: int, kind: str) -> None:
    response = httpx.Response(status, request=httpx.Request("POST", "https://api.anam.ai/x"))
    exc = httpx.HTTPStatusError("failure", request=response.request, response=response)
    assert AnamAdapter("k", "l").classify_error(exc) == kind


def test_tavus_concurrency_classified_as_failover() -> None:
    response = httpx.Response(
        400,
        json={"message": "maximum concurrent conversations"},
        request=httpx.Request("POST", "https://tavusapi.com/v2/conversations"),
    )
    exc = httpx.HTTPStatusError("limit", request=response.request, response=response)
    assert TavusAdapter("k", "s", "c", "https://host").classify_error(exc) == "failover"
