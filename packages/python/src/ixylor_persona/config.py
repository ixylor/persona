"""Persona configuration and loading."""

from __future__ import annotations

import json
import logging
import os
import re
import warnings
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Literal, cast

import yaml
from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    ValidationInfo,
    ValidatorFunctionWrapHandler,
    field_validator,
    model_validator,
)

from ._languages import base_language, language_label, normalize_language
from .providers.registry import _PROVIDERS, _ProviderName

ProviderName = _ProviderName
BrainMode = Literal["sdk", "provider"]
CameraMode = Literal["off", "optional", "required"]
SUPPORTED_PROVIDERS: tuple[ProviderName, ...] = tuple(_PROVIDERS)
"""Every built-in provider, in registry order."""
_CAMERA_PROVIDERS = frozenset(name for name, spec in _PROVIDERS.items() if spec.camera)

VoiceVendor = Literal["elevenlabs", "cartesia", "fish"]
ParityIssue = tuple[Literal["error", "warning"], str]
_TAVUS_VENDORS = ("cartesia", "elevenlabs")
_PERSONA_SUFFIXES = {".json", ".yaml", ".yml"}
_MAX_SESSION_SECONDS = 3600
_log = logging.getLogger(__name__)


class Failover(BaseModel):
    """Ordered provider policy."""

    order: list[ProviderName] | None = None
    """Explicit provider order, or ``None`` to inherit the server order at registration."""
    start_timeout_ms: int = Field(default=15000, ge=1000, le=120_000)
    media_stall_ms: int = Field(default=8000, ge=1000, le=60_000)
    return_to_primary: Literal[False] = False

    @field_validator("order", mode="wrap")
    @classmethod
    def _validate_injected_order(
        cls, value: object, handler: ValidatorFunctionWrapHandler, info: ValidationInfo
    ) -> list[ProviderName] | None:
        # The server can revalidate a previously resolved order with injected adapters.
        injected = (
            info.context.get("injected_providers") if isinstance(info.context, dict) else None
        )
        if (
            injected
            and isinstance(value, list)
            and all(
                isinstance(name, str) and (name in _PROVIDERS or name in injected) for name in value
            )
        ):
            return cast(list[ProviderName], value)
        return cast(list[ProviderName] | None, handler(value))


class InputConfig(BaseModel):
    """Initial media settings."""

    mode: Literal["hands_free", "push_to_talk"] = "hands_free"
    camera: CameraMode | None = None
    """Camera requirement: "off", "optional" (only camera-capable attempts receive video) or
    "required" (every provider in the order must accept the camera). ``None`` derives it from
    ``camera_to_provider``."""
    camera_to_provider: bool = False
    """Deprecated alias: ``True`` means ``camera: "optional"``."""
    perception_to_brain: bool = False

    @field_validator("camera", mode="before")
    @classmethod
    def _yaml_camera_off(cls, value: object) -> object:
        return "off" if value is False else value

    def _camera(self) -> CameraMode:
        if self.camera is not None:
            return self.camera
        return "optional" if self.camera_to_provider else "off"


class _BrainConfig(BaseModel):
    order: list[str] | None = Field(default=None, min_length=1, max_length=5)
    exhausted_line: str | None = None

    @field_validator("order")
    @classmethod
    def _validate_names(cls, value: list[str] | None) -> list[str] | None:
        if value is not None and (
            len(set(value)) != len(value)
            or any(not re.fullmatch("[a-z0-9_-]{1,64}", n) for n in value)
        ):
            raise ValueError("brain.order requires unique names matching [a-z0-9_-]{1,64}")
        return value


class IdleConfig(BaseModel):
    """When a call nobody speaks in is reported as idle, and when it is ended."""

    model_config = ConfigDict(extra="forbid")

    after_seconds: float = Field(default=180, ge=10, le=_MAX_SESSION_SECONDS)
    """Silence before the application hears ``idle``."""
    end_after_seconds: float | None = Field(default=120, ge=10, le=_MAX_SESSION_SECONDS)
    """Further silence before the call is ended. ``None`` never ends it."""


class VoiceSource(BaseModel):
    """Vendor voice the Anam voice was imported from, for failover parity checks.

    ``vendor`` also accepts the older key ``provider``.
    """

    vendor: VoiceVendor = Field(validation_alias=AliasChoices("vendor", "provider"))
    voice_id: str = Field(min_length=1, max_length=128)
    model: str | None = None


class VoiceDetection(BaseModel):
    """Anam voice detection overrides."""

    end_of_speech_sensitivity: float | None = Field(default=None, ge=0, le=1)
    silence_before_auto_end_turn_seconds: float | None = Field(default=None, ge=0.5, le=10)
    silence_before_session_end_seconds: float | None = Field(default=None, ge=30, le=7200)
    silence_before_skip_turn_seconds: float | None = Field(default=None, ge=0, le=900)
    """Hands-free only: silence before Anam prompts the user (push to talk always sends 0)."""


class AnamDataRetention(BaseModel):
    """What Anam keeps after a session (``sessionOptions.dataRetention``).

    Video recording is off by default. Transcripts are kept by default because the server
    reconciles Anam's transcript after each stop; set ``transcripts: false`` to opt out.
    """

    recording: bool = False
    transcripts: bool = True


class AnamDirectorNotes(BaseModel):
    """How a Cara 4 avatar acts: a ready-made style, or your own description of one."""

    model_config = ConfigDict(extra="forbid")

    preset_style: (
        Literal["neutral", "happy", "warm", "playful", "supportive", "sad", "angry", "distressed"]
        | None
    ) = None
    custom_style_prompt: str | None = Field(default=None, min_length=1, max_length=2000)
    custom_idling_style_prompt: str | None = Field(default=None, min_length=1, max_length=2000)
    """How the avatar acts while it is not speaking."""
    expressivity: float | None = Field(default=None, ge=0, le=1)
    """0 is subtle, 1 strongest. None uses Anam's default for the style."""

    @model_validator(mode="after")
    def _check_style(self) -> AnamDirectorNotes:
        if self.preset_style and (self.custom_style_prompt or self.custom_idling_style_prompt):
            raise ValueError("Use either preset_style or your own style prompts, not both")
        return self


class AnamConfig(BaseModel):
    """Anam persona settings."""

    avatar_id: str | None = Field(default=None, min_length=1, max_length=128)
    voice_id: str | None = Field(default=None, min_length=1, max_length=128)
    llm_id: str | None = Field(default=None, min_length=1, max_length=128)
    persona_id: str | None = Field(default=None, min_length=1, max_length=128)
    brain: BrainMode | None = None
    prompt_override: str | None = Field(default=None, min_length=1)
    """Provider mode only: system prompt sent to Anam in place of a saved persona's own prompt
    (or of the persona prompt for an ephemeral Anam persona). Without it a saved Anam persona
    keeps its own prompt and never receives the persona prompt."""
    avatar_model: str | None = None
    director_notes: AnamDirectorNotes | None = None
    """How the avatar acts. Needs a Cara 4 avatar model."""
    language: str | None = Field(default=None, min_length=1)
    """Speech recognition language for Anam only, for example `en`, in place of the persona's
    ``language``. None uses that, or the provider default."""
    voice_source: VoiceSource | None = None
    voice_detection: VoiceDetection | None = None
    data_retention: AnamDataRetention = Field(default_factory=AnamDataRetention)

    @model_validator(mode="after")
    def _check_identity(self) -> AnamConfig:
        if self.persona_id:
            if self.llm_id:
                raise ValueError("providers.anam.persona_id cannot be combined with llm_id")
        elif not self.avatar_id or not self.voice_id:
            field = "avatar_id" if not self.avatar_id else "voice_id"
            raise ValueError(f"providers.anam.{field} is required without a saved persona")
        if self.director_notes and self.persona_id:
            raise ValueError(
                "director_notes cannot be combined with persona_id: Anam ignores them there"
            )
        if self.director_notes and (self.avatar_model or "").startswith("cara-3"):
            raise ValueError("director_notes need a Cara 4 avatar_model: cara-3 ignores them")
        return self


class TavusTTS(BaseModel):
    """Tavus voice settings."""

    engine: Literal["cartesia", "elevenlabs"]
    external_voice_id: str = Field(min_length=1, max_length=128)
    model: str | None = None
    api_key_env: str | None = Field(default=None, pattern=r"^[A-Z_][A-Z0-9_]*$")
    """Name of a server environment variable holding the TTS vendor key for a private voice.
    Read when the SDK registers a PAL; never logged or sent to
    the browser."""


class TavusConfig(BaseModel):
    """Tavus PAL settings."""

    face_id: str = Field(min_length=1, max_length=128)
    pal_id: str | None = Field(default=None, min_length=1, max_length=128)
    tts: TavusTTS | None = None
    perception: Literal["off", "raven-1", "raven-2"] = "off"
    turn_taking_patience: Literal["low", "medium", "high"] = "medium"
    brain: BrainMode | None = None

    def _has_runtime_settings(self) -> bool:
        return (
            self.tts is not None
            or self.perception != "off"
            or self.turn_taking_patience != "medium"
        )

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
    prompt: str = ""
    greeting: str | None = None
    language: str | None = None
    """Language of the whole conversation, for example ``es`` or ``pt-BR``: what the LLM is told
    to speak, what the greeting is translated into and what the provider listens for."""
    language_instruction: str | None = None
    """Text added to the prompt in place of the SDK's own instruction to speak ``language``.
    ``""`` adds nothing and speaks the greeting exactly as written."""
    failover: Failover
    brain: _BrainConfig = Field(default_factory=_BrainConfig)
    brain_mode: BrainMode | None = None
    input: InputConfig = Field(default_factory=InputConfig)
    providers: Providers
    max_session_seconds: int = Field(default=900, ge=30, le=_MAX_SESSION_SECONDS)
    ending_soon_seconds: int | None = Field(default=None, ge=1, le=_MAX_SESSION_SECONDS)
    idle: IdleConfig | None = None
    """Idle detection. ``None`` (default) is off, ``True`` switches it on with its defaults."""
    metadata: dict[str, object] = Field(default_factory=dict)

    @field_validator("idle", mode="before")
    @classmethod
    def _idle_switch(cls, value: object) -> object:
        return {} if value is True else None if value is False else value

    @field_validator("language", mode="before")
    @classmethod
    def _yaml_norwegian(cls, value: object) -> object:
        """Accept YAML's unquoted ``language: no``, which PyYAML parses as ``False``."""
        return "no" if value is False else value

    @field_validator("language")
    @classmethod
    def _normalize_language(cls, value: str | None) -> str | None:
        return None if value is None else normalize_language(value)

    @property
    def _language_code(self) -> str | None:
        """The language as providers accept it, without region."""
        return base_language(self.language) if self.language else None

    def _with_language(self, prompt: str) -> str:
        """Add the instruction to speak the persona's language to a prompt."""
        if self.language is None:
            return prompt
        instruction = self.language_instruction
        if instruction is None:
            name = language_label(self.language)
            instruction = (
                f"Always speak {name}. Every reply must be in {name} for the whole conversation, "
                "even if these instructions, earlier messages or the user use another language."
            )
        return "\n\n".join(part for part in (prompt, instruction) if part)

    def _brain_mode(self, provider: ProviderName) -> BrainMode:
        settings = getattr(self.providers, provider, None)
        return (settings.brain if settings else None) or self.brain_mode or "sdk"

    def _uses_sdk_brain(self) -> bool:
        return any(self._brain_mode(provider) == "sdk" for provider in self.failover.order or ())

    @property
    def camera(self) -> CameraMode:
        """Configured camera preference: ``input.camera``, else derived from the deprecated
        ``input.camera_to_provider`` ("optional" when true)."""
        return self.input._camera()

    @property
    def effective_camera(self) -> CameraMode:
        """Camera requirement for a resolved order, or the preference before resolution."""
        order = self.failover.order
        return self.camera if order is None else self._camera_for(order)

    def _camera_for(self, order: Sequence[str]) -> CameraMode:
        # No camera-capable provider left in the order means no attempt can use the camera.
        if any(name in _CAMERA_PROVIDERS for name in order):
            return self.camera
        return "off"

    @model_validator(mode="after")
    def validate_policy(self) -> Persona:
        """Reject invalid provider order and camera policy."""
        if self.input.camera == "off" and self.input.camera_to_provider:
            raise ValueError("input.camera: off conflicts with camera_to_provider")
        order = self.failover.order
        if order is None:
            if not any(getattr(self.providers, name) is not None for name in SUPPORTED_PROVIDERS):
                raise ValueError("providers: configure at least one provider")
        else:
            self._validate_order(order)
        return self

    def _validate_order(self, order: list[ProviderName]) -> None:
        if not 1 <= len(order) <= 3 or len(set(order)) != len(order):
            raise ValueError("failover.order must contain 1..3 unique providers")
        for name in order:
            if name in _PROVIDERS and getattr(self.providers, name) is None:
                raise ValueError(f"providers.{name} required by failover.order")
        for name in order:
            if name in _PROVIDERS and (check := _PROVIDERS[name].check_policy):
                check(self)
        if self.camera == "required" and not all(name in _CAMERA_PROVIDERS for name in order):
            raise ValueError(
                "camera: required needs every provider in failover.order to accept the camera "
                "(Anam does not); use optional or a Tavus-only order"
            )


def load_personas(
    source: str | Path | Sequence[Persona | Mapping[str, object]],
    *,
    available: set[str] | None = None,
    provider_order: Sequence[str] | None = None,
) -> list[Persona]:
    """Load personas from JSON or YAML files, model instances, or mappings.

    Resolve missing orders from ``provider_order`` (built-in registry order by default),
    using only providers with a persona block and, when supplied, present in ``available``.
    An explicit persona order must use available providers.
    """
    default_order = _validate_provider_order(provider_order, available)
    return _read_personas(source, lambda persona: _resolve_order(persona, default_order, available))


def _validate_provider_order(
    order: Sequence[str] | None, available: set[str] | None
) -> tuple[ProviderName, ...]:
    if order is None:
        return tuple(name for name in SUPPORTED_PROVIDERS if available is None or name in available)
    if not isinstance(order, Sequence) or isinstance(order, str):
        # Use the same configuration error for invalid shapes and invalid values.
        raise ValueError("provider_order: expected 1..3 unique providers in a sequence")  # noqa: TRY004
    if not all(isinstance(name, str) for name in order):
        raise ValueError("provider_order: entries must be strings")
    if not 1 <= len(order) <= 3 or len(set(order)) != len(order):
        raise ValueError("provider_order: expected 1..3 unique providers")
    validated: list[ProviderName] = []
    for name in order:
        if name not in _PROVIDERS:
            raise ValueError(f"provider_order: unknown provider {name!r}")
        provider = cast(ProviderName, name)  # Membership above narrows to a registry key.
        if available is not None and provider not in available:
            raise ValueError(
                f"provider_order: {name} is not configured (set {_PROVIDERS[provider].key_env})"
            )
        validated.append(provider)
    return tuple(validated)


def _read_personas(
    source: str | Path | Sequence[Persona | Mapping[str, object]],
    resolve: Callable[[Persona], Persona],
) -> list[Persona]:
    if isinstance(source, (str, Path)):
        path = Path(source)
        files = (
            sorted(
                (
                    file
                    for file in path.iterdir()
                    if file.is_file() and file.suffix in _PERSONA_SUFFIXES
                ),
                key=lambda file: file.name,
            )
            if path.is_dir()
            else [path]
        )
        entries = [entry for file in files for entry in _read_persona_file(file)]
    else:
        entries = [(item, f"personas[{i}]") for i, item in enumerate(source)]
    personas = []
    names: set[str] = set()
    for value, location in entries:
        try:
            persona = value if isinstance(value, Persona) else Persona.model_validate(value)
            if persona.name in names:
                raise ValueError(f"name: duplicate persona {persona.name}")
            persona = resolve(persona)
            tavus = persona.providers.tavus
            if (
                isinstance(source, (str, Path))
                and tavus
                and tavus.pal_id
                and tavus._has_runtime_settings()
            ):
                _log.warning("persona.tavus_pal_settings_ignored", extra={"provider": "tavus"})
        except ValidationError as exc:
            # Without the values: a prompt does not belong in a start-up log.
            problems = "; ".join(
                f"{'.'.join(map(str, error['loc'])) or 'persona'}: {error['msg']}"
                for error in exc.errors(include_input=False, include_url=False)
            )
            raise ValueError(f"{location}: {problems}") from None
        except ValueError as exc:
            raise ValueError(f"{location}: {exc}") from exc
        names.add(persona.name)
        personas.append(persona)
    return personas


def _read_persona_file(file: Path) -> list[tuple[object, str]]:
    if file.suffix not in _PERSONA_SUFFIXES:
        raise ValueError(f"{file}: unsupported persona file suffix {file.suffix!r}")
    with file.open(encoding="utf-8") as handle:
        try:
            data = json.load(handle) if file.suffix == ".json" else yaml.safe_load(handle)
        except (ValueError, yaml.YAMLError) as exc:
            raise ValueError(f"{file}: {exc}") from exc
    if isinstance(data, list):
        return [(item, f"{file}[{i}]") for i, item in enumerate(data)]
    return [(data, str(file))]


def _resolve_order(
    persona: Persona, default_order: Sequence[ProviderName], available: set[str] | None
) -> Persona:
    order = persona.failover.order
    if order is None:
        order = [name for name in default_order if getattr(persona.providers, name) is not None]
        if not order:
            providers = ", ".join(default_order)
            raise ValueError(
                f"failover.order: none of the server's providers ({providers}) "
                "is configured in this persona"
            )
        failover = persona.failover.model_copy(update={"order": order})
        persona = persona.model_copy(update={"failover": failover})
        # model_copy bypasses validation, including camera policy against the effective order.
        persona._validate_order(order)
    for name in order:
        if available is not None and name not in available:
            raise ValueError(f"failover.order: missing server key for {name}")
    # Without a declared source voice nothing can be compared; `setup` reports that case.
    declared = persona.providers.anam and persona.providers.anam.voice_source
    for _, message in voice_parity_issues(persona) if declared else []:
        warnings.warn(message, stacklevel=3)
    anam = persona.providers.anam
    if persona.language and "anam" in order and anam and anam.persona_id:
        # Both live at Anam, where the SDK can replace a prompt but not add to it.
        warnings.warn(
            "language does not change a saved Anam persona's own prompt or speech recognition: "
            "set them in Anam Lab",
            stacklevel=3,
        )
    return persona


def voice_parity_issues(persona: Persona) -> list[ParityIssue]:
    """Say whether the Anam and Tavus voices of a persona can be the same voice.

    Only checked when both providers are in ``failover.order``. ElevenLabs and Cartesia voices
    can be shared (Anam imports them; Tavus uses the vendor id); Fish Audio voices are
    Anam-only, so parity is impossible (``error``). Different ids or models, or no
    ``anam.voice_source`` to compare with, are ``warning``s: the voice may change on failover.
    """
    anam = persona.providers.anam
    tavus = persona.providers.tavus
    order = persona.failover.order
    if (
        order is None
        or anam is None
        or tavus is None
        or "anam" not in order
        or "tavus" not in order
    ):
        return []
    source = anam.voice_source
    if source is None:
        return [("warning", "voice parity unverified: set providers.anam.voice_source")]
    if source.vendor not in _TAVUS_VENDORS:
        impossible = "voice parity impossible: Fish voices are Anam-only; Tavus supports "
        return [("error", impossible + "cartesia or elevenlabs")]
    if tavus.tts is None:
        return [("warning", "voice parity unverified: set providers.tavus.tts")]
    if (source.vendor, source.voice_id) != (tavus.tts.engine, tavus.tts.external_voice_id):
        return [("warning", "voice will change on failover")]
    if source.model and tavus.tts.model and source.model != tavus.tts.model:
        return [("warning", "voice model will change on failover")]
    return []


def env_settings() -> dict[str, str | None]:
    """Read server settings from environment."""
    return {
        key: os.environ.get(env)
        for key, env in {
            "public_base_url": "PERSONA_PUBLIC_BASE_URL",
            **{spec.key_setting: spec.key_env for spec in _PROVIDERS.values()},
            "provider_order": "PERSONA_PROVIDER_ORDER",
            "brain_secret": "PERSONA_BRAIN_SECRET",
            "brain_mode": "PERSONA_BRAIN_MODE",
            "tavus_callback_secret": "PERSONA_TAVUS_CALLBACK_SECRET",
            "anam_llm_id": "ANAM_LLM_ID",
            "tavus_pal_id": "TAVUS_PAL_ID",
            "anam_api_key_id": "ANAM_API_KEY_ID",
        }.items()
    }


def _parse_provider_order(value: str) -> list[str]:
    order = [entry.strip() for entry in value.split(",")]
    if not all(order):
        raise ValueError("provider_order: empty entry in PERSONA_PROVIDER_ORDER")
    return order
