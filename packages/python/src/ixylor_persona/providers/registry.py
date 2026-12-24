"""Internal registry for the server's built-in providers."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import TYPE_CHECKING, Literal, Protocol

from .._languages import ANAM_LANGUAGES, TAVUS_LANGUAGES

if TYPE_CHECKING:
    from datetime import datetime

    import httpx

    from ..config import Persona
    from ..store import _TavusPalStore
    from .base import ProviderAdapter

    class _OwnedAdapter(ProviderAdapter, Protocol):
        """Built-in adapter whose resources are closed by the server."""

        async def aclose(self) -> None: ...


_ProviderName = Literal["anam", "tavus"]


@dataclass(frozen=True)
class _AdapterSettings:
    public_base_url: str
    prefix: str
    brain_secret: str = field(repr=False)
    tavus_callback_secret: str = field(repr=False)
    anam_llm_id: str | None
    anam_api_key_id: str | None
    http_client: httpx.AsyncClient | None
    dev_mode: bool
    tavus_pal_id: str | None = None
    pal_store: _TavusPalStore | None = None
    clock: Callable[[], datetime] | None = None


@dataclass(frozen=True)
class _ProviderSpec:
    key_setting: str
    key_env: str
    create_adapter: Callable[[str, _AdapterSettings], _OwnedAdapter | None]
    check_readiness: Callable[[Persona, _AdapterSettings], None]
    ptt_config: Callable[[Persona], object]
    check_policy: Callable[[Persona], None] | None = None
    camera: bool = False
    """Attempts on this provider can receive the user's camera."""


def _create_anam(key: str, settings: _AdapterSettings) -> _OwnedAdapter:
    from .anam import AnamAdapter

    return AnamAdapter(
        key, settings.anam_llm_id or "", settings.http_client, api_key_id=settings.anam_api_key_id
    )


def _check_anam_readiness(persona: Persona, settings: _AdapterSettings) -> None:
    cfg = persona.providers.anam
    assert cfg is not None
    if persona._brain_mode("anam") == "provider":
        if not (cfg.persona_id or cfg.llm_id):
            raise ValueError("providers.anam.llm_id requires an Anam LLM ID or saved persona ID")
        if not cfg.persona_id and not (cfg.prompt_override or persona.prompt):
            raise ValueError("prompt is required for an Anam LLM")
    elif cfg.persona_id or cfg.llm_id or cfg.prompt_override:
        field = "persona_id" if cfg.persona_id else "llm_id" if cfg.llm_id else "prompt_override"
        raise ValueError(f"providers.anam.{field} requires provider brain mode")
    elif not settings.anam_llm_id:
        raise ValueError("anam_llm_id missing; run ixylor-persona setup")


def _anam_ptt_config(persona: Persona) -> object:
    from .anam import persona_voice_detection

    # The browser sends the camelCase voiceDetectionOptions for the current mode.
    return persona_voice_detection(persona)


def _check_anam_policy(persona: Persona) -> None:
    anam = persona.providers.anam
    if anam is None or anam.language or anam.persona_id:
        return  # Anam does not get the persona's language
    if (code := persona._language_code) and code not in ANAM_LANGUAGES:
        raise ValueError(
            f'language "{code}" is not in Anam\'s documented list. Set providers.anam.language to '
            "a code Anam accepts, or remove anam from the provider order"
        )


def _create_tavus(key: str, settings: _AdapterSettings) -> _OwnedAdapter:
    from .tavus import TavusAdapter

    return TavusAdapter(
        key,
        settings.brain_secret,
        settings.tavus_callback_secret,
        settings.public_base_url,
        settings.prefix,
        settings.http_client,
        settings.dev_mode,
        default_pal_id=settings.tavus_pal_id,
        pal_store=settings.pal_store,
        clock=settings.clock,
    )


def _check_tavus_readiness(persona: Persona, settings: _AdapterSettings) -> None:
    tavus = persona.providers.tavus
    assert tavus is not None
    if persona._brain_mode("tavus") == "provider":
        if not tavus.pal_id or tavus._has_runtime_settings():
            raise ValueError(
                "providers.tavus.pal_id requires a hosted PAL with no runtime overrides"
            )
    elif not (tavus.pal_id or settings.tavus_pal_id):
        raise ValueError(
            "providers.tavus.pal_id missing; run "
            "ixylor-persona setup and set TAVUS_PAL_ID to the printed deployment PAL id"
        )


def _check_tavus_policy(persona: Persona) -> None:
    tavus = persona.providers.tavus
    if (code := persona._language_code) and code not in TAVUS_LANGUAGES:
        raise ValueError(
            f'language "{code}" is not supported by Tavus. Remove tavus from the provider order '
            "or choose another language"
        )
    # An explicit PAL's own perception layer is verified during pre-flight.
    if persona.camera != "off" and (
        tavus is None or (tavus.perception == "off" and not tavus.pal_id)
    ):
        field = "input.camera" if persona.input.camera is not None else "input.camera_to_provider"
        raise ValueError(f"{field} requires tavus.perception or an explicit tavus.pal_id")


_PROVIDERS: Mapping[_ProviderName, _ProviderSpec] = MappingProxyType(
    {
        "anam": _ProviderSpec(
            key_setting="anam_api_key",
            key_env="ANAM_API_KEY",
            create_adapter=_create_anam,
            check_readiness=_check_anam_readiness,
            ptt_config=_anam_ptt_config,
            check_policy=_check_anam_policy,
        ),
        "tavus": _ProviderSpec(
            key_setting="tavus_api_key",
            key_env="TAVUS_API_KEY",
            create_adapter=_create_tavus,
            check_readiness=_check_tavus_readiness,
            ptt_config=lambda persona: {"participant_pause_sensitivity": "high"},
            check_policy=_check_tavus_policy,
            camera=True,
        ),
    }
)
