"""Persona configuration and YAML loading."""

from __future__ import annotations

import os
import warnings
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel, Field, field_validator, model_validator

ProviderName = Literal["anam", "tavus"]


class Failover(BaseModel):
    """Ordered provider policy."""

    order: list[ProviderName]
    start_timeout_ms: int = Field(default=15000, ge=1000, le=120_000)
    media_stall_ms: int = Field(default=8000, ge=1000, le=60_000)
    return_to_primary: Literal[False] = False


class InputConfig(BaseModel):
    """Initial media settings."""

    mode: Literal["hands_free", "push_to_talk"] = "hands_free"
    camera_to_provider: bool = False


class VoiceSource(BaseModel):
    """Original voice identity for failover parity checks."""

    provider: str
    voice_id: str


class VoiceDetection(BaseModel):
    """Anam voice detection overrides."""

    end_of_speech_sensitivity: float | None = Field(default=None, ge=0, le=1)
    silence_before_auto_end_turn_seconds: float | None = Field(default=None, ge=0.5, le=10)
    silence_before_session_end_seconds: float | None = Field(default=None, ge=30, le=7200)


class AnamConfig(BaseModel):
    """Anam persona settings."""

    avatar_id: str
    voice_id: str
    avatar_model: str | None = None
    voice_source: VoiceSource | None = None
    voice_detection: VoiceDetection | None = None


class TavusTTS(BaseModel):
    """Tavus voice settings."""

    engine: Literal["cartesia", "elevenlabs"]
    external_voice_id: str
    model: str | None = None


class TavusConfig(BaseModel):
    """Tavus PAL settings."""

    face_id: str
    pal_id: str | None = None
    tts: TavusTTS
    perception: Literal["off", "raven-1", "raven-2"] = "off"
    turn_taking_patience: Literal["low", "medium", "high"] = "medium"

    @field_validator("perception", mode="before")
    @classmethod
    def _yaml_off(cls, value: object) -> object:
        """Accept YAML's unquoted ``perception: off``, which PyYAML parses as ``False``."""
        return "off" if value is False else value


class Providers(BaseModel):
    """Configured provider settings."""

    anam: AnamConfig | None = None
    tavus: TavusConfig | None = None


class Persona(BaseModel):
    """A server-owned conversation persona."""

    name: str = Field(pattern=r"^[a-z0-9-]+$")
    prompt: str
    greeting: str | None = None
    failover: Failover
    input: InputConfig = Field(default_factory=InputConfig)
    providers: Providers
    max_session_seconds: int = Field(default=900, ge=30, le=3600)
    metadata: dict[str, object] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_policy(self) -> Persona:
        """Reject invalid provider order and camera policy."""
        order = self.failover.order
        if not 1 <= len(order) <= 3 or len(set(order)) != len(order):
            raise ValueError("failover.order must contain 1..3 unique providers")
        for name in order:
            if getattr(self.providers, name) is None:
                raise ValueError(f"providers.{name} required by failover.order")
        if (
            self.input.camera_to_provider
            and "tavus" in order
            and (self.providers.tavus is None or self.providers.tavus.perception == "off")
        ):
            raise ValueError("input.camera_to_provider requires tavus.perception")
        return self


def load_personas(
    source: str | Path | list[Persona], *, available: set[str] | None = None
) -> list[Persona]:
    """Load YAML personas and warn about voice changes on failover."""
    if isinstance(source, list):
        personas = source
    else:
        path = Path(source)
        files = (
            sorted(path.glob("*.yaml")) + sorted(path.glob("*.yml")) if path.is_dir() else [path]
        )
        personas = []
        for file in files:
            with file.open(encoding="utf-8") as handle:
                personas.append(Persona.model_validate(yaml.safe_load(handle)))
    names: set[str] = set()
    for persona in personas:
        if persona.name in names:
            raise ValueError(f"name: duplicate persona {persona.name}")
        names.add(persona.name)
        for name in persona.failover.order:
            if available is not None and name not in available:
                raise ValueError(f"failover.order: missing server key for {name}")
        anam = persona.providers.anam
        tavus = persona.providers.tavus
        if anam and anam.voice_source and tavus:
            voice = anam.voice_source
            if (voice.provider, voice.voice_id) != (tavus.tts.engine, tavus.tts.external_voice_id):
                warnings.warn("voice will change on failover", stacklevel=2)
    return personas


def env_settings() -> dict[str, str | None]:
    """Read server settings from environment."""
    return {
        key: os.environ.get(env)
        for key, env in {
            "public_base_url": "PERSONA_PUBLIC_BASE_URL",
            "anam_api_key": "ANAM_API_KEY",
            "tavus_api_key": "TAVUS_API_KEY",
            "brain_secret": "PERSONA_BRAIN_SECRET",
            "tavus_callback_secret": "PERSONA_TAVUS_CALLBACK_SECRET",
            "anam_llm_id": "ANAM_LLM_ID",
        }.items()
    }
