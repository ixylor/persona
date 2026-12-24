"""Typed construction using the same models as file-based personas."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Self

from pydantic import BaseModel, ModelWrapValidatorHandler, ValidationError, model_validator

from ._errors import PersonaConfigError
from .config import (
    AnamConfig,
    BrainMode,
    CameraMode,
    IdleConfig,
    Persona,
    ProviderName,
    TavusConfig,
    TavusTTS,
)
from .models import InputMode


def _persona_error(exc: ValidationError) -> PersonaConfigError:
    issue = exc.errors(include_input=False, include_url=False)[0]
    # The model's own policy checks start with a fixed field name.
    message = issue["msg"].removeprefix("Value error, ")
    location = ".".join(map(str, issue["loc"]))
    if not location:
        location = message.split()[0].rstrip(":")
    return PersonaConfigError(location, message)


class _PublicSettings(BaseModel):
    @model_validator(mode="wrap")
    @classmethod
    def _typed_errors(cls, value: object, handler: ModelWrapValidatorHandler[Self]) -> Self:
        try:
            return handler(value)
        except ValidationError as exc:
            raise _persona_error(exc) from None


# The typed-error wrapper comes first so it also wraps the base model's own validators.
class AnamSettings(_PublicSettings, AnamConfig):
    """Anam settings with SDK-typed validation errors."""


class TavusSettings(_PublicSettings, TavusConfig):
    """Tavus settings with SDK-typed validation errors, including nested voice settings."""

    @model_validator(mode="after")
    def _check_pal(self) -> Self:
        _reject_pal_overrides(self)
        return self


def _reject_pal_overrides(config: TavusConfig) -> None:
    if config.pal_id and config._has_runtime_settings():
        raise PersonaConfigError(
            "providers.tavus.pal_id",
            "An explicit PAL already defines its voice, perception and turn-taking. "
            "Remove pal_id or omit tts, perception and turn_taking_patience overrides.",
            "tavus",
        )


class IdleSettings(_PublicSettings, IdleConfig):
    """Idle detection times with SDK-typed validation errors."""


class TavusVoice(_PublicSettings, TavusTTS):
    """Tavus voice settings with SDK-typed validation errors."""


def build_persona(
    *,
    prompt: str | None = None,
    brain: BrainMode | None = None,
    greeting: str | None = None,
    providers: Sequence[ProviderName] | None = None,
    anam: AnamConfig | None = None,
    tavus: TavusConfig | None = None,
    max_session_seconds: int = 900,
    input_mode: InputMode = "hands_free",
    camera_to_provider: bool = False,
    perception_to_brain: bool = False,
    name: str | None = None,
    camera: CameraMode | None = None,
    language: str | None = None,
    language_instruction: str | None = None,
    idle: bool | IdleConfig = False,
    ending_soon_seconds: int | None = None,
) -> Persona:
    """Build a validated persona for a customer-owned session endpoint.

    Args:
        prompt (str | None): System prompt for the SDK brain or an ephemeral Anam LLM. Never
            sent to a saved Anam persona (use AnamSettings.prompt_override) or a hosted Tavus
            PAL. Built-in model adapters require it; a custom brain may leave it empty.
            Example: "Coach sales calls."
        brain (BrainMode | None): "sdk" or "provider". None inherits the server default (SDK).
        greeting (str | None): First spoken line. Defaults to None (silent). Example: "Hi!"
        providers (Sequence[ProviderName] | None): Unique "anam"/"tavus" names in primary-first
            order, each with settings. Defaults to None (inherit the server order).
            Example: ["anam", "tavus"].
        anam (AnamSettings | None): Anam avatar, voice and optional model, language, voice
            detection, retention and voice provenance. Defaults to None.
            Example: AnamSettings(avatar_id="avatar", voice_id="voice", language="en").
        tavus (TavusSettings | None): Tavus face, optional PAL, TTS, perception and turn-taking.
            Defaults to None. Example: TavusSettings(face_id="r123").
        max_session_seconds (int): Whole session limit, 30 through 3600. Defaults to 900.
            Example: 300.
        input_mode (InputMode): "hands_free" (default) or "push_to_talk". Example: "push_to_talk".
        camera_to_provider (bool): Deprecated alias: True means camera="optional".
            Defaults to False.
        perception_to_brain (bool): Pass current-turn Tavus perception to the brain.
            Defaults to False. Example: True.
        name (str | None): Lowercase letters, digits and hyphens. Defaults to None (generate
            a name). Example: "sales-coach".
        camera (CameraMode | None): "off", "optional" or "required". Camera attempts need
            Tavus with perception (runtime perception or an explicit PAL whose perception is
            verified in pre-flight). "required" needs every provider in the order to accept
            the camera; Anam does not. Defaults to None (derive from camera_to_provider).
            Example: "optional".
        language (str | None): Language of the whole conversation as a code, optionally with a
            region. The LLM is told to speak it, the greeting is translated into it by a
            built-in LLM, and the provider listens for it. Defaults to None (nothing is added).
            Example: "es" or "pt-BR".
        language_instruction (str | None): Replaces the text the SDK adds to the prompt for
            language. "" adds nothing and speaks the greeting exactly as written. Defaults to
            None (the SDK's own text). Example: "Speak informal Mexican Spanish."
        ending_soon_seconds (int | None): Warn this many seconds before the time limit.
        idle (bool | IdleSettings): Report a call nobody speaks in, and end it if the silence
            goes on. True means after 180 seconds, and 120 seconds more. Defaults to False.
            Example: IdleSettings(after_seconds=60, end_after_seconds=None) only reports.

    Returns:
        Persona: Validated configuration for this session.

    Raises:
        PersonaConfigError: A field or combination of settings is invalid.
    """
    try:
        persona = Persona.model_validate(
            {
                "name": "persona-" + uuid.uuid4().hex if name is None else name,
                "prompt": "" if prompt is None else prompt,
                "brain_mode": brain,
                "greeting": greeting,
                "language": language,
                "language_instruction": language_instruction,
                "max_session_seconds": max_session_seconds,
                "ending_soon_seconds": ending_soon_seconds,
                "idle": idle.model_dump() if isinstance(idle, IdleConfig) else idle,
                "failover": {"order": providers},
                "input": {
                    "mode": input_mode,
                    "camera": camera,
                    "camera_to_provider": camera_to_provider,
                    "perception_to_brain": perception_to_brain,
                },
                "providers": {
                    "anam": anam.model_dump(warnings=False)
                    if isinstance(anam, AnamConfig)
                    else anam,
                    "tavus": tavus.model_dump(warnings=False)
                    if isinstance(tavus, TavusConfig)
                    else tavus,
                },
            }
        )
    except ValidationError as exc:
        raise _persona_error(exc) from None
    if persona.providers.tavus is not None:
        _reject_pal_overrides(persona.providers.tavus)
    return persona
