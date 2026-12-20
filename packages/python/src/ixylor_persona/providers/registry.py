"""Internal registry for the server's built-in providers."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import TYPE_CHECKING, Literal, Protocol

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
    brain_secret: str
    tavus_callback_secret: str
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


def _create_anam(key: str, settings: _AdapterSettings) -> _OwnedAdapter | None:
    from .anam import AnamAdapter

    if not settings.anam_llm_id:
        return None
    return AnamAdapter(
        key, settings.anam_llm_id, settings.http_client, api_key_id=settings.anam_api_key_id
    )


def _check_anam_readiness(persona: Persona, settings: _AdapterSettings) -> None:
    if not settings.anam_llm_id:
        raise ValueError("anam_llm_id missing; run ixylor-persona setup")


def _anam_ptt_config(persona: Persona) -> object:
    from .anam import voice_detection_sets

    # The browser sends the camelCase voiceDetectionOptions for the current mode.
    cfg = persona.providers.anam
    return voice_detection_sets(cfg.voice_detection if cfg else None)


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
    if tavus is None or not (tavus.pal_id or settings.tavus_pal_id):
        raise ValueError(
            f"persona {persona.name}: providers.tavus.pal_id missing; run "
            "ixylor-persona setup and set TAVUS_PAL_ID to the printed deployment PAL id"
        )


def _check_tavus_policy(persona: Persona) -> None:
    tavus = persona.providers.tavus
    if persona.input.camera_to_provider and (tavus is None or tavus.perception == "off"):
        raise ValueError("input.camera_to_provider requires tavus.perception")


_PROVIDERS: Mapping[_ProviderName, _ProviderSpec] = MappingProxyType(
    {
        "anam": _ProviderSpec(
            key_setting="anam_api_key",
            key_env="ANAM_API_KEY",
            create_adapter=_create_anam,
            check_readiness=_check_anam_readiness,
            ptt_config=_anam_ptt_config,
        ),
        "tavus": _ProviderSpec(
            key_setting="tavus_api_key",
            key_env="TAVUS_API_KEY",
            create_adapter=_create_tavus,
            check_readiness=_check_tavus_readiness,
            ptt_config=lambda persona: {"participant_pause_sensitivity": "high"},
            check_policy=_check_tavus_policy,
        ),
    }
)
