"""Bounded, read-mostly checks before provider session creation."""

from __future__ import annotations

import asyncio
import logging
import os
import uuid
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal

import httpx
from pydantic import BaseModel, Field, SkipValidation

from ._errors import PersonaConfigError, SessionStartError, _definite_rejection, _unauthorized
from .brains import FallbackBrain
from .brains.registry import _validate_brain_env_order
from .config import CameraMode, Persona, ProviderName
from .models import BrainContext
from .providers.anam import AnamAdapter
from .providers.base import ProviderAdapter
from .providers.tavus import TavusAdapter, _pal_brain_url

_Check = Literal["none", "ids", "strict"]
_CacheKey = tuple[str, ...]
_log = logging.getLogger(__name__)


@dataclass(frozen=True)
class _ValidationWarning:
    provider: ProviderName
    code: Literal["preflight_unavailable"]


class ValidationReport(BaseModel):
    """Successful pre-flight result or a report that checks were explicitly skipped."""

    ok: Literal[True] = True
    check: _Check
    providers: list[SkipValidation[ProviderName]]
    primary_llm: str | None = None
    warnings: list[_ValidationWarning] = Field(default_factory=list)
    camera: CameraMode = "off"
    """Effective camera requirement for the eligible providers: the persona's own setting, or
    "off" when no eligible provider accepts the camera."""


@dataclass(frozen=True)
class _Resource:
    provider: ProviderName
    kind: str
    identifier: str
    field: str
    require_sdk_url: bool = False
    require_perception: bool = False

    @property
    def key(self) -> _CacheKey:
        return (
            self.provider,
            self.kind,
            self.identifier,
            str(self.require_sdk_url),
            str(self.require_perception),
        )

    def error(self, suffix: str, message: str) -> SessionStartError:
        return SessionStartError(
            f"{self.provider}_{self.kind}_{suffix}",
            message,
            provider=self.provider,
            field=self.field,
        )


async def _parallel(*checks: Awaitable[None]) -> None:
    results = await asyncio.gather(*checks, return_exceptions=True)
    failures = [result for result in results if isinstance(result, BaseException)]
    if failures:
        # A definitive error wins over a transient failure from a parallel GET.
        for error in failures:
            if isinstance(error, PersonaConfigError):
                raise error
        raise next(
            (
                error
                for error in failures
                if isinstance(error, SessionStartError) and error.http_status == 422
            ),
            failures[0],
        )


class _Preflight:
    def __init__(self, clock: Callable[[], datetime], timeout: float, base: str) -> None:
        self._clock = clock
        self._timeout = timeout
        self._base = base
        self._positive: OrderedDict[_CacheKey, datetime] = OrderedDict()

    def _hit(self, key: _CacheKey) -> bool:
        expires = self._positive.get(key)
        if expires is None:
            return False
        if expires <= self._clock():
            del self._positive[key]
            return False
        self._positive.move_to_end(key)
        return True

    def _remember(self, key: _CacheKey, seconds: int) -> None:
        self._positive[key] = self._clock() + timedelta(seconds=seconds)
        self._positive.move_to_end(key)
        if len(self._positive) > 512:
            self._positive.popitem(last=False)

    @staticmethod
    def _unavailable(provider: ProviderName | None = None) -> SessionStartError:
        return SessionStartError(
            "preflight_unavailable",
            "Pre-flight validation is temporarily unavailable.",
            provider=provider,
            http_status=503,
        )

    async def _id(
        self,
        resource: _Resource,
        get: Callable[[], Awaitable[httpx.Response]],
        *,
        deadline: float | None = None,
    ) -> None:
        if self._hit(resource.key):
            return
        if deadline is None:
            deadline = self._deadline()
        if asyncio.get_running_loop().time() >= deadline:
            raise TimeoutError("Pre-flight deadline reached")
        async with asyncio.timeout_at(deadline):
            response = await get()
        if resource.provider == "tavus" and response.status_code == 400:
            raise resource.error("not_found", f"The configured {resource.kind} was not found.")
        # Definite rejections are configuration errors on every provider, primary or fallback;
        # only availability failures (timeouts, 408, 429, 5xx) may skip a fallback.
        rejection = _definite_rejection(
            resource.provider, response.status_code, resource.kind, resource.field
        )
        if rejection is not None:
            raise rejection
        response.raise_for_status()
        if resource.kind == "face":
            data = response.json()
            if not isinstance(data, dict) or not isinstance(data.get("status"), str):
                raise ValueError("Missing Tavus face status")
            if data["status"] != "completed":
                raise resource.error("not_ready", "The Tavus face is still unavailable.")
        elif resource.kind == "llm" and resource.require_sdk_url:
            data = response.json()
            urls = data.get("urls") if isinstance(data, dict) else None
            if (
                not isinstance(urls, list)
                or not urls
                or any(
                    not isinstance(item, dict) or item.get("url") != self._base + "/brain"
                    for item in urls
                )
            ):
                raise resource.error(
                    "foreign", "The Anam LLM does not use this deployment's brain."
                )
        elif resource.kind == "pal":
            data = response.json()
            if resource.require_sdk_url and _pal_brain_url(data) != self._base + "/brain/v1":
                raise resource.error(
                    "foreign", "The Tavus PAL does not use this deployment's brain."
                )
            if resource.require_perception and not _pal_perception(data):
                raise resource.error(
                    "camera_unavailable", "The Tavus PAL has no perception for the camera."
                )
        self._remember(resource.key, 600)

    def _deadline(self) -> float:
        return asyncio.get_running_loop().time() + self._timeout

    async def _anam(self, adapter: AnamAdapter, persona: Persona) -> None:
        cfg = persona.providers.anam
        assert cfg is not None  # The effective order requires this provider block.
        sdk = persona._brain_mode("anam") == "sdk"
        deadline = self._deadline()

        async def check(kind: str, plural: str, identifier: str, field: str) -> None:
            await self._id(
                _Resource("anam", kind, identifier, field, sdk and kind == "llm"),
                lambda: adapter._check_id(plural, identifier),
                deadline=deadline,
            )

        if not sdk and cfg.persona_id:
            checks = [check("persona", "personas", cfg.persona_id, "providers.anam.persona_id")]
            if cfg.avatar_id:
                checks.append(check("avatar", "avatars", cfg.avatar_id, "providers.anam.avatar_id"))
            if cfg.voice_id:
                checks.append(check("voice", "voices", cfg.voice_id, "providers.anam.voice_id"))
            await _parallel(*checks)
            return
        assert cfg.avatar_id and cfg.voice_id  # Required for ephemeral personas.
        llm_id = adapter._llm_id if sdk else cfg.llm_id
        assert llm_id  # Server readiness requires the effective LLM ID.
        await _parallel(
            check("avatar", "avatars", cfg.avatar_id, "providers.anam.avatar_id"),
            check("voice", "voices", cfg.voice_id, "providers.anam.voice_id"),
            check("llm", "llms", llm_id, "ANAM_LLM_ID" if sdk else "providers.anam.llm_id"),
        )

    async def _tavus(self, adapter: TavusAdapter, persona: Persona, check: _Check) -> str | None:
        cfg = persona.providers.tavus
        assert cfg is not None  # The effective order requires this provider block.
        face = _Resource("tavus", "face", cfg.face_id, "providers.tavus.face_id")
        sdk = persona._brain_mode("tavus") == "sdk"
        runtime = adapter._needs_runtime_pal(persona)
        deadline = self._deadline()
        field = "providers.tavus.pal_id" if cfg.pal_id or runtime else "TAVUS_PAL_ID"
        # An explicit PAL's own perception layer decides whether it can use the camera.
        perception = persona.camera != "off" and cfg.pal_id is not None

        async def verify(pal_id: str) -> None:
            await self._id(
                _Resource("tavus", "pal", pal_id, field, sdk, perception),
                lambda: adapter._get_pal(pal_id),
                deadline=None if runtime else deadline,
            )

        async def verify_face() -> None:
            await self._id(face, lambda: adapter._get_face(cfg.face_id), deadline=deadline)

        pal_id: str | None
        if runtime:
            await verify_face()
            async with asyncio.timeout_at(deadline):
                pal_id = await adapter._runtime_pal(cfg, verify=verify)
        else:
            pal_id = cfg.pal_id or adapter._default_pal_id
            assert pal_id is not None  # The deployment default or explicit PAL is required.
            await _parallel(verify_face(), verify(pal_id))
        if check == "strict":
            async with asyncio.timeout_at(deadline):
                response = await adapter._test_conversation(
                    cfg.face_id, pal_id, persona._language_code
                )
            if response.status_code in (401, 403):
                raise _unauthorized("tavus")
            if response.status_code in (400, 404, 422):
                raise SessionStartError(
                    "tavus_combination_invalid",
                    "Tavus rejected the face and PAL combination."
                    if persona.language is None
                    else "Tavus rejected the combination of face, PAL and language.",
                    provider="tavus",
                    field=field,
                )
            response.raise_for_status()
        return pal_id if runtime else None

    async def run(
        self,
        persona: Persona,
        check: _Check,
        adapters: Mapping[ProviderName, ProviderAdapter],
        brain: object,
        env_brain: bool,
    ) -> tuple[ValidationReport, str | None]:
        order = persona.failover.order
        assert order is not None  # Persona preparation resolves the effective order.
        # Everything knowable locally fails first, before any provider is asked anything.
        _check_local(persona, order, adapters)
        llms = (
            (persona.brain.order or brain._order)
            if persona._uses_sdk_brain() and isinstance(brain, FallbackBrain)
            else ()
        )
        primary = llms[0] if llms else None
        report = ValidationReport(
            check=check, providers=order, primary_llm=primary, camera=persona._camera_for(order)
        )
        if check == "none":
            return report, None
        if persona._uses_sdk_brain():
            # Definite brain configuration is checked across the original order.
            _check_brain_config(llms, brain, env_brain)

        runtime_pal_id: str | None = None

        async def provider_ready(name: ProviderName) -> None:
            nonlocal runtime_pal_id
            adapter = adapters[name]
            try:
                if isinstance(adapter, AnamAdapter):
                    await self._anam(adapter, persona)
                elif isinstance(adapter, TavusAdapter):
                    runtime_pal_id = await self._tavus(adapter, persona, check)
            except (httpx.HTTPError, ValueError, TimeoutError) as exc:
                primary_provider = name == order[0]
                event = (
                    "preflight.provider_failed"
                    if primary_provider
                    else "preflight.fallback_skipped"
                )
                _log.warning(
                    event,
                    extra={"event": event, "provider": name, "error_class": type(exc).__name__},
                )
                if primary_provider:
                    raise self._unavailable(name) from None
                report.warnings.append(_ValidationWarning(name, "preflight_unavailable"))

        await _parallel(*(provider_ready(name) for name in order))
        skipped = {warning.provider for warning in report.warnings}
        report.providers = [name for name in order if name not in skipped]
        report.camera = persona._camera_for(report.providers)
        sdk_providers = [name for name in report.providers if persona._brain_mode(name) == "sdk"]
        if not sdk_providers:
            # Availability-dependent brain requirements apply to the surviving order only.
            report.primary_llm = None
        elif check == "strict" and primary is not None and isinstance(brain, FallbackBrain):
            await self._probe_brain(brain, primary, persona, sdk_providers[0])
        return report, runtime_pal_id

    async def _probe_brain(
        self, brain: FallbackBrain, primary: str, persona: Persona, provider: ProviderName
    ) -> None:
        key = ("brain", primary)
        if self._hit(key):
            return
        context = BrainContext(
            persona.model_copy(update={"prompt": "Respond with one word."}),
            "preflight-" + uuid.uuid4().hex,
            [],
            {},
            provider,
        )
        try:
            async with asyncio.timeout(self._timeout * 0.9):
                await brain._probe_primary(primary, context)
        except Exception as exc:  # noqa: BLE001 - sanitize arbitrary model failures
            _log.warning(
                "preflight.brain_failed",
                extra={"llm": primary, "error_class": type(exc).__name__},
            )
            raise _brain_error(primary, http_status=503) from None
        self._remember(key, 180)


def _check_local(
    persona: Persona, order: list[ProviderName], adapters: Mapping[ProviderName, ProviderAdapter]
) -> None:
    for name in order:
        adapter = adapters.get(name)
        cfg = persona.providers.tavus
        if isinstance(adapter, TavusAdapter) and cfg and adapter._needs_runtime_pal(persona):
            # Runtime PAL prerequisites: public HTTPS URL, secrets and private voice keys.
            adapter._runtime_body(cfg)


def _check_brain_config(llms: Sequence[str], brain: object, env_brain: bool) -> None:
    for llm in llms:
        if env_brain:
            try:
                _validate_brain_env_order((llm,), os.environ)
            except ValueError as exc:
                raise _brain_error(llm) from exc
        if isinstance(brain, FallbackBrain) and not brain._entry_ready(llm):
            raise _brain_error(llm)
    if not callable(brain):
        raise _brain_error(None)


def _pal_perception(data: object) -> bool:
    layers = data.get("layers") if isinstance(data, dict) else None
    perception = layers.get("perception") if isinstance(layers, dict) else None
    model = perception.get("perception_model") if isinstance(perception, dict) else None
    return isinstance(model, str) and model not in ("", "off")


def _brain_error(name: str | None, *, http_status: int = 422) -> SessionStartError:
    name = name[:64] if name else None
    message = f"Brain {name!r} is unavailable." if name else "The custom brain is unavailable."
    return SessionStartError(
        "brain_unavailable",
        message,
        field="brain.order",
        http_status=http_status,
        details=[{"llm": name}] if name else None,
    )
