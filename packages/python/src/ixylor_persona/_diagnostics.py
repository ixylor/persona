"""HTTPS readiness probes and the CLI's one-turn brain smoke test."""

from __future__ import annotations

import asyncio
import os
import socket
import sys
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from urllib.parse import urlsplit

import httpx

from .brains import FallbackBrain
from .brains.registry import _BUILTINS, _validate_brain_env_order
from .config import Persona
from .models import BrainContext

_Resolver = Callable[[str, int], Awaitable[None]]


async def _resolve(host: str, port: int) -> None:
    await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)


def _https_base(url: str, prefix: str) -> str:
    parts = urlsplit(url)
    if parts.username is not None:
        raise ValueError("Public base URL must not contain credentials")
    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.query
        or parts.fragment
        or parts.port == 0
    ):
        raise ValueError(f"Public base URL must be an HTTPS URL with a host, got {url!r}")
    return url.rstrip("/") + prefix


async def _health(http: httpx.AsyncClient, base: str, resolve_host: _Resolver) -> None:
    parts = urlsplit(base)
    assert parts.hostname is not None  # _https_base validates it before probing.
    await resolve_host(parts.hostname, parts.port or 443)
    response = await http.get(base + "/health", follow_redirects=False)
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict) or data.keys() != {"ok"} or data["ok"] is not True:
        raise ValueError("Unexpected /health response")


async def _wait_for_health(
    http: httpx.AsyncClient,
    base: str,
    wait_seconds: float,
    resolve_host: _Resolver,
    clock: Callable[[], float],
    sleep: Callable[[float], Awaitable[None]],
) -> None:
    deadline = clock() + wait_seconds
    delay = 0.5
    while (remaining := deadline - clock()) > 0:
        try:
            async with asyncio.timeout(min(remaining, 5)):
                await _health(http, base, resolve_host)
            return
        except (OSError, httpx.HTTPError, ValueError):
            remaining = deadline - clock()
            if remaining <= 0:
                break
            await sleep(min(delay, remaining))
            delay = min(delay * 2, 5)
    raise SystemExit(f"Setup could not reach {base}/health over HTTPS within {wait_seconds:g}s")


async def _check_brain(clock: Callable[[], float]) -> bool:
    raw_order = os.getenv("PERSONA_BRAIN_ORDER", "")
    order = [name.strip() for name in raw_order.split(",")]
    if (
        not all(order)
        or any(name not in _BUILTINS for name in order)
        or len(set(order)) != len(order)
    ):
        print(
            "Set PERSONA_BRAIN_ORDER to an ordered list of built-in brain names.", file=sys.stderr
        )
        return False
    name = order[0]
    try:
        _validate_brain_env_order(order, os.environ)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return False
    # Use the primary through the same streaming chain with a single possible upstream call.
    try:
        adapter = _BUILTINS[name].create(os.environ)
        try:
            brain = FallbackBrain({name: adapter}, [name], hold_back_words=0, exhausted_line="")
            persona = Persona.model_validate(
                {
                    "name": "check",
                    "prompt": "Reply with only the word OK.",
                    "failover": {},
                    "providers": {"anam": {"avatar_id": "check", "voice_id": "check"}},
                }
            )
            ctx = BrainContext(persona, "check", [{"role": "user", "content": "Test."}], {}, "anam")
            begin = clock()
            async with asyncio.timeout(15), aclosing(brain(ctx)) as stream:
                async for chunk in stream:
                    if chunk.strip():
                        print(
                            f"Brain {name} first tokens in {(clock() - begin) * 1000:.0f} ms: {chunk[:120]!r}"
                        )
                        return True
        finally:
            if close := getattr(adapter, "aclose", None):
                await close()
    except Exception as exc:  # noqa: BLE001 - avoid printing upstream credentials or payloads
        print(f"Brain {name} check failed ({type(exc).__name__}).", file=sys.stderr)
        return False
    print(f"Brain {name} returned no text.", file=sys.stderr)
    return False
