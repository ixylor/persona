"""Bounded, read-mostly checks before provider session creation."""

from __future__ import annotations

import asyncio
import logging
import os
import uuid
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal

import httpx
from pydantic import BaseModel, SkipValidation

from ._errors import SessionStartError
from .brains import FallbackBrain
from .brains.registry import _validate_brain_env_order
from .config import Persona, ProviderName
from .models import BrainContext
from .providers.anam import AnamAdapter
from .providers.base import ProviderAdapter
from .providers.tavus import TavusAdapter, _pal_brain_url

_Check = Literal["none", "ids", "strict"]
_CacheKey = tuple[str, ...]
_log = logging.getLogger(__name__)


class ValidationReport(BaseModel):
    """Successful pre-flight result or a report that checks were explicitly skipped."""

    ok: Literal[True] = True
    check: _Check
    providers: list[SkipValidation[ProviderName]]
    primary_llm: str | None = None


@dataclass(frozen=True)
class _Resource:
    provider: ProviderName
    kind: str
    identifier: str
    field: str

    @property
    def key(self) -> _CacheKey:
        return self.provider, self.kind, self.identifier

    def error(self, suffix: str, message: str) -> SessionStartError:
        return SessionStartError(
            f"{self.provider}_{self.kind}_{suffix}",
            message,
            provider=self.provider,
            field=self.field,
        )


async def _parallel(*checks: Awaitable[None]) -> None:
    tasks = [asyncio.ensure_future(check) for check in checks]
    try:
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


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

    async def _id(self, resource: _Resource, get: Callable[[], Awaitable[httpx.Response]]) -> None:
        if self._hit(resource.key):
            return
        response = await get()
        if response.status_code == 404 or (
            resource.provider == "tavus" and response.status_code == 400
        ):
            raise resource.error("not_found", f"The configured {resource.kind} was not found.")
        response.raise_for_status()
        if resource.kind == "face":
            data = response.json()
            if not isinstance(data, dict) or not isinstance(data.get("status"), str):
                raise ValueError("Missing Tavus face status")
            if data["status"] != "completed":
                raise resource.error("not_ready", "The Tavus face is still unavailable.")
        elif resource.kind == "llm":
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
        elif resource.kind == "pal" and _pal_brain_url(response.json()) != self._base + "/brain/v1":
            raise resource.error("foreign", "The Tavus PAL does not use this deployment's brain.")
        self._remember(resource.key, 600)

    async def _anam(self, adapter: AnamAdapter, persona: Persona) -> None:
        cfg = persona.providers.anam
        assert cfg is not None  # The effective order requires this provider block.

        async def check(kind: str, plural: str, identifier: str, field: str) -> None:
            await self._id(
                _Resource("anam", kind, identifier, field),
                lambda: adapter._check_id(plural, identifier),
            )

        await _parallel(
            check("avatar", "avatars", cfg.avatar_id, "providers.anam.avatar_id"),
            check("voice", "voices", cfg.voice_id, "providers.anam.voice_id"),
            check("llm", "llms", adapter._llm_id, "ANAM_LLM_ID"),
        )

    async def _tavus(self, adapter: TavusAdapter, persona: Persona, check: _Check) -> str | None:
        cfg = persona.providers.tavus
        assert cfg is not None  # The effective order requires this provider block.
        face = _Resource("tavus", "face", cfg.face_id, "providers.tavus.face_id")
        await self._id(face, lambda: adapter._get_face(cfg.face_id))
        runtime = adapter._needs_runtime_pal(persona)
        field = "providers.tavus.pal_id" if cfg.pal_id or runtime else "TAVUS_PAL_ID"

        async def verify(pal_id: str) -> None:
            await self._id(
                _Resource("tavus", "pal", pal_id, field), lambda: adapter._get_pal(pal_id)
            )

        pal_id: str | None
        if runtime:
            pal_id = await adapter._runtime_pal(cfg, verify=verify)
        else:
            pal_id = cfg.pal_id or adapter._default_pal_id
            assert pal_id is not None  # The deployment default or explicit PAL is required.
            await verify(pal_id)
        if check == "strict":
            response = await adapter._test_conversation(cfg.face_id, pal_id)
            if response.status_code in (400, 404, 422):
                raise SessionStartError(
                    "tavus_combination_invalid",
                    "Tavus rejected the face and PAL combination.",
                    provider="tavus",
                    field=field,
                )
            response.raise_for_status()
        return pal_id if runtime else None

    async def _provider(
        self, name: ProviderName, adapter: ProviderAdapter, persona: Persona, check: _Check
    ) -> str | None:
        try:
            if isinstance(adapter, AnamAdapter):
                await self._anam(adapter, persona)
            elif isinstance(adapter, TavusAdapter):
                return await self._tavus(adapter, persona, check)
        except (httpx.HTTPError, ValueError, TimeoutError) as exc:
            _log.warning(
                "preflight.provider_failed",
                extra={"provider": name, "error_class": type(exc).__name__},
            )
            raise self._unavailable(name) from None
        return None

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
        llms = (persona.brain.order or brain._order) if isinstance(brain, FallbackBrain) else ()
        primary = llms[0] if llms else None
        report = ValidationReport(check=check, providers=order, primary_llm=primary)
        if check == "none":
            return report, None

        async def brain_ready() -> None:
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
            if check != "strict" or primary is None or not isinstance(brain, FallbackBrain):
                return
            key = ("brain", primary)
            if self._hit(key):
                return
            context = BrainContext(
                persona.model_copy(update={"prompt": "Respond with one word."}),
                "preflight-" + uuid.uuid4().hex,
                [],
                {},
                order[0],
            )
            try:
                async with asyncio.timeout(self._timeout * 0.9):
                    await brain._probe_primary(primary, context)
            except Exception as exc:  # noqa: BLE001 - sanitize arbitrary model failures
                _log.warning(
                    "preflight.brain_failed",
                    extra={"llm": primary, "error_class": type(exc).__name__},
                )
                raise _brain_error(primary) from None
            self._remember(key, 180)

        runtime_pal_id: str | None = None

        async def provider_ready(name: ProviderName) -> None:
            nonlocal runtime_pal_id
            if pal_id := await self._provider(name, adapters[name], persona, check):
                runtime_pal_id = pal_id

        try:
            async with asyncio.timeout(self._timeout):
                await _parallel(
                    brain_ready(),
                    *(provider_ready(name) for name in order),
                )
        except TimeoutError:
            raise self._unavailable() from None
        return report, runtime_pal_id


def _brain_error(name: str | None) -> SessionStartError:
    name = name[:64] if name else None
    message = f"Brain {name!r} is unavailable." if name else "The custom brain is unavailable."
    return SessionStartError(
        "brain_unavailable",
        message,
        field="brain.order",
        http_status=503,
        details=[{"llm": name}] if name else None,
    )
