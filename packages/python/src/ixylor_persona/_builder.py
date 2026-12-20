"""Typed construction using the same models as file-based personas."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Self

from pydantic import BaseModel, ModelWrapValidatorHandler, ValidationError, model_validator

from ._errors import PersonaConfigError
from .config import (
    AnamConfig,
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


class AnamSettings(AnamConfig, _PublicSettings):
    """Anam settings with SDK-typed validation errors."""


class TavusSettings(TavusConfig, _PublicSettings):
    """Tavus settings with SDK-typed validation errors, including nested voice settings."""


class TavusVoice(TavusTTS, _PublicSettings):
    """Tavus voice settings with SDK-typed validation errors."""


def build_persona(
    *,
    prompt: str,
    greeting: str | None = None,
    providers: Sequence[ProviderName] | None = None,
    anam: AnamConfig | None = None,
    tavus: TavusConfig | None = None,
    max_session_seconds: int = 900,
    input_mode: InputMode = "hands_free",
    camera_to_provider: bool = False,
    perception_to_brain: bool = False,
    name: str | None = None,
) -> Persona:
    """Build a validated persona for a customer-owned session endpoint.

    Args:
        prompt (str): Required system prompt for the server brain. Example: "Coach sales calls."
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
        camera_to_provider (bool): Allow the user's camera with Tavus perception enabled.
            Defaults to False. Example: True with perception="raven-2".
        perception_to_brain (bool): Pass current-turn Tavus perception to the brain.
            Defaults to False. Example: True.
        name (str | None): Lowercase letters, digits and hyphens. Defaults to None (generate
            a name). Example: "sales-coach".

    Returns:
        Persona: Validated configuration for this session.

    Raises:
        PersonaConfigError: A field or combination of settings is invalid.
    """
    try:
        return Persona.model_validate(
            {
                "name": "persona-" + uuid.uuid4().hex if name is None else name,
                "prompt": prompt,
                "greeting": greeting,
                "max_session_seconds": max_session_seconds,
                "failover": {"order": providers},
                "input": {
                    "mode": input_mode,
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
