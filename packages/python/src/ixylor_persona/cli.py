"""Persona provider setup and session management commands."""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import re
import secrets
import sys
import time
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from urllib.parse import quote, quote_plus, unquote

import httpx

from ._diagnostics import _check_brain, _health, _https_base, _resolve, _Resolver, _wait_for_health
from .brains.registry import _validate_builtin_order
from .config import (
    Persona,
    TavusConfig,
    _parse_provider_order,
    _read_personas,
    _resolve_order,
    _validate_provider_order,
    env_settings,
    voice_parity_issues,
)
from .providers.anam import AnamAdapter
from .providers.base import _IncompleteListingError, _read_resource, _write_resource
from .providers.registry import _PROVIDERS
from .providers.tavus import _PALS_URL, TavusAdapter, _pal_patch
from .server import _validate_server_secrets

_OwnedSession = tuple[AnamAdapter | TavusAdapter, dict[str, object]]
_ANAM_LLMS_URL = "https://api.anam.ai/v1/llms"
_ENV_LINE = re.compile(r"\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)")
_ENV_QUOTED = re.compile(r"(?:'([^']*)'|\"([^\"]*)\")\s*(?:#.*)?")


def _load_env(path: Path) -> None:
    for number, line in enumerate(path.read_text(encoding="utf-8-sig").splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = _ENV_LINE.fullmatch(line)
        if match is None:
            raise ValueError(f"{path}:{number}: expected KEY=VALUE")
        key, value = match.groups()
        if value.startswith(("'", '"')):
            quoted = _ENV_QUOTED.fullmatch(value)
            if quoted is None:
                raise ValueError(f"{path}:{number}: invalid quoted value")
            value = quoted[1] if quoted[1] is not None else quoted[2]
        else:
            value = re.split(r"(?:^|\s+)#", value, maxsplit=1)[0].rstrip()
        os.environ.setdefault(key, value)


def _check_voices(personas: list[Persona]) -> None:
    """Print voice-parity warnings; refuse to register anything when parity is impossible."""
    errors: list[str] = []
    for persona in personas:
        for level, message in voice_parity_issues(persona):
            print(f"{level.upper()} {persona.name}: {message}")
            if level == "error":
                errors.append(f"{persona.name}: {message}")
        tts = persona.providers.tavus.tts if persona.providers.tavus else None
        if tts and tts.api_key_env and not os.environ.get(tts.api_key_env, "").strip():
            errors.append(f"{persona.name}: {tts.api_key_env} is not set (providers.tavus.tts)")
    if errors:
        raise SystemExit("Setup stopped: " + "; ".join(errors))


async def setup(
    args: argparse.Namespace,
    client: httpx.AsyncClient | None = None,
    *,
    resolve_host: _Resolver | None = None,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> None:
    """Register custom LLM and PAL resources, or print masked requests.

    Refuses non-HTTPS public URLs, impossible voice parity (Fish on Tavus) and private Tavus
    voices whose key variable is unset, before any provider call.
    Live setup filters inherited orders to providers with API keys.
    """
    env = env_settings()
    provider_default = env["brain_mode"] == "provider"
    if provider_default and not args.personas:
        print("Provider-hosted brain mode: setup is unnecessary.")
        return
    try:
        base = _https_base(args.public_base_url, args.prefix)
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
    wait_seconds = getattr(args, "wait_seconds", 60.0)
    if not math.isfinite(wait_seconds) or wait_seconds <= 0:
        raise SystemExit("--wait-seconds must be a positive finite number")
    env_order = env["provider_order"]
    default_order = _validate_provider_order(
        _parse_provider_order(env_order) if env_order is not None else None, None
    )
    secret = os.environ.get("PERSONA_BRAIN_SECRET", "")
    keys = {name: (env[spec.key_setting] or "").strip() for name, spec in _PROVIDERS.items()}
    configured = tuple(name for name in default_order if keys[name])
    missing: set[str] = set()
    hosted: dict[str, set[str]] = {"anam": set(), "tavus": set()}

    def resolve_for_setup(persona: Persona) -> Persona:
        if provider_default and persona.brain_mode is None:
            persona = persona.model_copy(update={"brain_mode": "provider"})
        _collect_hosted(persona, hosted)
        if args.dry_run:
            return _resolve_order(persona, default_order, None)
        explicit = persona.failover.order
        if explicit is not None:
            missing.update(_PROVIDERS[name].key_env for name in explicit if not keys[name])
            return _resolve_order(persona, default_order, None)
        candidates = [
            name for name in default_order if getattr(persona.providers, name) is not None
        ]
        if candidates and not any(keys[name] for name in candidates):
            missing.update(_PROVIDERS[name].key_env for name in candidates)
            return persona
        # Voice checks should only see providers eligible for live setup.
        excluded: dict[str, None] = {name: None for name in _PROVIDERS if name not in configured}
        persona = persona.model_copy(
            update={"providers": persona.providers.model_copy(update=excluded)}
        )
        return _resolve_order(persona, configured, None)

    personas = _read_personas(args.personas, resolve_for_setup) if args.personas else []
    replace = bool(getattr(args, "replace", False))
    targets = {
        name
        for persona in personas
        for name in persona.failover.order or ()
        if persona._brain_mode(name) == "sdk"
    }
    if not provider_default:
        targets.update(configured)
    elif not targets:
        print("Provider-hosted brain mode: setup is unnecessary.")
        return
    preview_all = args.dry_run and not args.personas and not configured
    if preview_all:
        targets.update(default_order)
        needed = " or ".join(_PROVIDERS[name].key_env for name in default_order)
        print(f"No provider key is set: previewing every provider. Live setup needs {needed}.")
    if not args.dry_run and not targets and not missing:
        missing.update(_PROVIDERS[name].key_env for name in default_order)
    if not args.dry_run and not secret.strip():
        missing.add("PERSONA_BRAIN_SECRET")
    existing_pal = os.getenv("TAVUS_PAL_ID") or None
    existing_llm = os.environ.get("ANAM_LLM_ID") or None
    assignments: dict[str, TavusConfig] = {}
    if replace:
        for persona in personas:
            cfg = persona.providers.tavus
            if (
                cfg is None
                or cfg.pal_id is None
                or "tavus" not in (persona.failover.order or ())
                or persona._brain_mode("tavus") == "provider"
            ):
                continue
            if cfg.pal_id == existing_pal or (
                cfg.pal_id in assignments and cfg != assignments[cfg.pal_id]
            ):
                raise SystemExit(f"Conflicting setup settings for Tavus PAL {cfg.pal_id!r}.")
            assignments[cfg.pal_id] = cfg
    face = os.getenv("TAVUS_DEFAULT_FACE_ID", "").strip() or next(
        (
            p.providers.tavus.face_id
            for p in personas
            if p.providers.tavus and "tavus" in (p.failover.order or ())
        ),
        "",
    )
    if preview_all and not face:
        face = "<TAVUS_DEFAULT_FACE_ID>"
    if "tavus" in targets and (not existing_pal or replace) and not face:
        missing.add("TAVUS_DEFAULT_FACE_ID")
    if replace:
        # Customer-hosted resources are immutable: refuse before the first provider request.
        writes = {
            ("anam", existing_llm) if "anam" in targets else None,
            ("tavus", existing_pal) if "tavus" in targets else None,
            *(("tavus", pal_id) for pal_id in assignments),
        }
        for write in sorted(w for w in writes if w is not None and w[1]):
            provider, identifier = write
            assert identifier is not None  # Filtered above.
            if identifier in hosted[provider]:
                raise SystemExit(
                    f"Setup refuses to replace {provider} resource {identifier!r}: a persona "
                    "uses it as a provider-hosted resource."
                )
    if missing:
        raise SystemExit(
            "Setup requires these environment variables: " + ", ".join(sorted(missing))
        )
    _check_voices(personas)
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=10)
    try:
        if not args.dry_run:
            await _wait_for_health(http, base, wait_seconds, resolve_host or _resolve, clock, sleep)
        if "anam" in targets and existing_llm and not replace:
            # Reused as-is: it still calls the URL and secret it was registered with.
            print(f"ANAM_LLM_ID={existing_llm} kept (set; pass --replace to update it)")
        elif "anam" in targets:
            await _setup_anam(http, base, secret, keys["anam"], existing_llm, dry_run=args.dry_run)
        tavus = TavusAdapter(
            keys["tavus"],
            secret,
            os.environ.get("PERSONA_TAVUS_CALLBACK_SECRET", ""),
            args.public_base_url,
            args.prefix,
            http,
        )
        for persona in personas:
            cfg = persona.providers.tavus
            if (
                cfg is None
                or not cfg.pal_id
                or cfg.pal_id == existing_pal
                or "tavus" not in (persona.failover.order or ())
                or persona._brain_mode("tavus") == "provider"
            ):
                continue
            if not replace:
                print(
                    f"{persona.name} PAL_ID={cfg.pal_id} kept "
                    "(in the persona file; pass --replace to update it)"
                )
                continue
            await _setup_pal(
                tavus, tavus.pal_body(persona), cfg.pal_id, f"{persona.name} PAL_ID", args.dry_run
            )
        if "tavus" in targets:
            if existing_pal and not replace:
                print(f"TAVUS_PAL_ID={existing_pal} kept (set; pass --replace to update it)")
            else:
                body = tavus._pal_body(TavusConfig(face_id=face), "ixylor-persona-deployment")
                await _setup_pal(tavus, body, existing_pal, "TAVUS_PAL_ID", args.dry_run)
    except httpx.HTTPStatusError as exc:
        voice_keys = [
            os.getenv(tts.api_key_env, "")
            for persona in personas
            if (tavus_cfg := persona.providers.tavus) and (tts := tavus_cfg.tts) and tts.api_key_env
        ]
        _registration_error(
            exc, [secret, *keys.values(), *voice_keys, env["tavus_callback_secret"] or ""]
        )
        raise
    finally:
        if owns_client:
            await http.aclose()


def _collect_hosted(persona: Persona, hosted: dict[str, set[str]]) -> None:
    """Record every resource ID a persona uses in provider-hosted brain mode."""
    anam = persona.providers.anam
    if anam is not None and persona._brain_mode("anam") == "provider":
        hosted["anam"].update(i for i in (anam.llm_id, anam.persona_id) if i)
    tavus = persona.providers.tavus
    if tavus is not None and tavus.pal_id and persona._brain_mode("tavus") == "provider":
        hosted["tavus"].add(tavus.pal_id)


async def _setup_anam(
    http: httpx.AsyncClient,
    base: str,
    secret: str,
    api_key: str,
    llm_id: str | None,
    *,
    dry_run: bool,
) -> None:
    body: dict[str, object] = {
        "displayName": "Ixylor Persona Brain",
        "llmFormat": "openai",
        "urls": [{"url": base + "/brain"}],
        "modelName": "ixylor-persona-brain",
        "secret": secret,
    }
    method = "PUT" if llm_id else "POST"
    url = f"{_ANAM_LLMS_URL}/{quote(llm_id, safe='')}" if llm_id else _ANAM_LLMS_URL
    if dry_run:
        print(f"{method} {url} " + json.dumps({**body, "secret": "***"}))
        return
    headers = {"Authorization": f"Bearer {api_key}"}
    if llm_id:
        current = await _read_resource(http, _ANAM_LLMS_URL, llm_id, headers)
        if current.status_code == 404:
            llm_id, method, url = None, "POST", _ANAM_LLMS_URL
        else:
            current.raise_for_status()
            try:
                data = current.json()
                urls = data.get("urls") if isinstance(data, dict) else None
                owned = (
                    isinstance(urls, list)
                    and data.get("modelName") == "ixylor-persona-brain"
                    and any(
                        isinstance(item, dict)
                        and isinstance(endpoint := item.get("url"), str)
                        and endpoint.endswith("/brain")
                        for item in urls
                    )
                )
            except ValueError:
                owned = False
            if not owned:
                raise SystemExit(
                    f"Cannot replace Anam LLM {llm_id!r}: SDK ownership could not be verified"
                )
    response = await _write_resource(http, method, url, body, headers, allow_missing=bool(llm_id))
    if llm_id and response.status_code != 404:
        print(f"ANAM_LLM_ID={llm_id} updated")
        return
    if llm_id:
        response = await _write_resource(http, "POST", _ANAM_LLMS_URL, body, headers)
    print("ANAM_LLM_ID=" + str(response.json()["id"]))


async def _setup_pal(
    tavus: TavusAdapter, body: dict[str, object], pal_id: str | None, label: str, dry_run: bool
) -> None:
    if not dry_run:
        try:
            updated = pal_id is not None and await tavus._update_pal(pal_id, body)
        except ValueError as exc:
            raise SystemExit(str(exc)) from None
        if updated:
            print(f"{label}={pal_id} updated")
        else:
            print(f"{label}=" + await tavus._create_pal(body))
        return
    layers = body["layers"]
    if isinstance(layers, dict) and isinstance(layers.get("llm"), dict):
        layers["llm"]["api_key"] = "***"
    if isinstance(layers, dict) and "api_key" in layers.get("tts", {}):
        layers["tts"]["api_key"] = "***"
    if pal_id:
        print(f"PATCH {_PALS_URL}/{quote(pal_id, safe='')} " + json.dumps(_pal_patch(body)))
    else:
        print(f"POST {_PALS_URL} " + json.dumps(body))


def _mask_text(text: str, values: list[str]) -> str:
    for value in values:
        text = text.replace(value, "***")
    return text


def _redact_json(value: object, variants: list[str]) -> object:
    if isinstance(value, str):
        return _mask_text(value, variants)
    if isinstance(value, list):
        return [_redact_json(item, variants) for item in value]
    if isinstance(value, dict):
        return {
            _mask_text(key, variants): (
                "***"
                if re.search(
                    r"authorization|apikey|secret|token|password|credential",
                    re.sub(r"[^a-z]", "", key.lower()),
                )
                else _redact_json(item, variants)
            )
            for key, item in value.items()
        }
    return value


def _registration_error(exc: httpx.HTTPStatusError, secret_values: list[str]) -> None:
    request = exc.request
    provider = "Anam LLM" if request.url.host == "api.anam.ai" else "Tavus PAL"
    operation = {"POST": "create", "GET": "ownership lookup"}.get(request.method, "update")
    identifier = (
        "" if operation == "create" else unquote(request.url.raw_path.decode().rsplit("/", 1)[-1])
    )
    variants = sorted(
        {
            form
            for value in secret_values
            if value
            for encoded in (
                value,
                quote(value, safe=""),
                quote_plus(value),
                json.dumps(value)[1:-1],
                json.dumps(value, ensure_ascii=False)[1:-1],
            )
            for form in (encoded, encoded.replace("/", r"\/"))
        },
        key=len,
        reverse=True,
    )
    identifier = _mask_text(identifier, variants)
    try:
        body = json.dumps(_redact_json(exc.response.json(), variants), ensure_ascii=False)
    except (ValueError, RecursionError):
        body = _mask_text(exc.response.text, variants)
    resource = f" {identifier!r}" if identifier else ""
    message = f"{provider} {operation}{resource} failed with HTTP {exc.response.status_code}"
    body = "".join(char if char.isprintable() else " " for char in body).strip()
    encoded = body.encode("utf-8", errors="replace")
    preview = encoded[:1024].decode("utf-8", errors="ignore")
    print(f"{message}. {preview}{'…' if len(encoded) > 1024 else ''}".rstrip(), file=sys.stderr)


async def _check(
    args: argparse.Namespace,
    http: httpx.AsyncClient,
    *,
    resolve_host: _Resolver = _resolve,
    clock: Callable[[], float] = time.monotonic,
) -> int:
    env = env_settings()
    problems: list[str] = []
    keys: set[str] = {
        name for name, spec in _PROVIDERS.items() if (env[spec.key_setting] or "").strip()
    }
    raw_order = env["provider_order"]
    try:
        providers = (
            _validate_provider_order(_parse_provider_order(raw_order), None)
            if raw_order is not None
            else keys
        )
    except ValueError as exc:
        problems.append(str(exc))
        providers = keys
    if not providers:
        problems.append("Set ANAM_API_KEY or TAVUS_API_KEY for the deployment.")
    try:
        _validate_provider_order(list(providers), keys)
    except ValueError as exc:
        problems.append(str(exc))
    mode = env["brain_mode"]
    if mode not in (None, "sdk", "provider"):
        problems.append('PERSONA_BRAIN_MODE must be "sdk" or "provider".')
    if mode == "provider":
        for problem in problems:
            print(problem, file=sys.stderr)
        if problems:
            return 2
        print(
            "Provider-hosted brain mode: setup is unnecessary. "
            "The server validates your resource IDs when you validate or start a persona."
        )
        return 0
    try:
        _validate_server_secrets(
            env["brain_secret"] or "", env["tavus_callback_secret"] or "", "tavus" in keys
        )
        if (raw_brain := os.getenv("PERSONA_BRAIN_ORDER")) is not None:
            _validate_builtin_order((name.strip() for name in raw_brain.split(",")), os.environ)
    except ValueError as exc:
        problems.append(str(exc))
    required = {"PERSONA_BRAIN_SECRET": env["brain_secret"]}
    if "anam" in providers:
        required.update(ANAM_API_KEY=env["anam_api_key"], ANAM_LLM_ID=env["anam_llm_id"])
    if "tavus" in providers:
        required.update(
            TAVUS_API_KEY=env["tavus_api_key"],
            TAVUS_PAL_ID=env["tavus_pal_id"],
            PERSONA_TAVUS_CALLBACK_SECRET=env["tavus_callback_secret"],
        )
    problems.extend(
        f"{key} is required." for key, value in required.items() if not (value or "").strip()
    )
    url = args.public_base_url or env["public_base_url"]
    if not url:
        problems.append("Set PERSONA_PUBLIC_BASE_URL or pass --public-base-url.")
    else:
        try:
            base = _https_base(url, args.prefix)
        except ValueError as exc:
            problems.append(str(exc))
        else:
            try:
                async with asyncio.timeout(10):
                    await _health(http, base, resolve_host)
                print(f"HTTPS health OK at {base}/health")
            except (OSError, httpx.HTTPError, ValueError):
                problems.append(f"Could not reach {base}/health over HTTPS or verify its response.")
            try:
                async with asyncio.timeout(10):
                    response = await http.post(
                        base + "/brain/v1/chat/completions",
                        headers={
                            "Authorization": "Bearer ixylor-check-" + secrets.token_urlsafe(18)
                        },
                        json={},
                        follow_redirects=False,
                    )
                if response.status_code == 401 and response.json() == {
                    "detail": {"error": "unauthorized"}
                }:
                    print("Brain route rejected the invalid secret.")
                else:
                    problems.append(
                        f"Brain route did not return the SDK's 401 (HTTP {response.status_code})."
                    )
            except (OSError, httpx.HTTPError, ValueError):
                problems.append(
                    f"Could not verify the brain route at {base}/brain/v1/chat/completions."
                )
            if getattr(args, "verify_brain_secret", False) and not problems:
                try:
                    async with asyncio.timeout(10):
                        response = await http.post(
                            base + "/brain/v1/chat/completions",
                            headers={"Authorization": f"Bearer {env['brain_secret']}"},
                            json={},
                            follow_redirects=False,
                        )
                    if response.status_code != 400 or response.json() != {
                        "error": "invalid_request"
                    }:
                        raise ValueError("Unexpected authenticated brain response")
                    print("Brain route accepted the configured secret.")
                except (OSError, httpx.HTTPError, ValueError):
                    problems.append(
                        "Could not verify the configured brain secret at the SDK route."
                    )
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems or (args.brain and not await _check_brain(clock)):
        return 2
    print("Deployment check passed.")
    return 0


async def _owned_sessions(
    http: httpx.AsyncClient,
    keys: dict[str, str],
) -> tuple[list[_OwnedSession], int | None, list[str]]:
    """Collect this SDK's own open sessions, Anam's account-wide count and listing failures.

    Providers are isolated: a failure listing one provider is reported and the other
    provider is still listed (and, for ``kill-all``, still cleaned up).
    """
    owned: list[_OwnedSession] = []
    account_anam: int | None = None
    errors: list[str] = []
    if key := keys.get("anam"):
        anam = AnamAdapter(key, "", http, api_key_id=os.environ.get("ANAM_API_KEY_ID") or None)
        try:
            account_anam = await anam.account_active_count()
        except Exception as exc:  # noqa: BLE001 - informational figure only
            errors.append(f"anam account count: {type(exc).__name__}")
        try:
            owned.extend((anam, item) for item in await anam.list_active())
        except _IncompleteListingError as exc:
            owned.extend((anam, item) for item in exc.items)
            errors.append(str(exc))
        except Exception as exc:  # noqa: BLE001 - Tavus is still listed
            errors.append(f"anam listing: {type(exc).__name__}")
    if key := keys.get("tavus"):
        tavus = TavusAdapter(key, "", "", "https://localhost", client=http)
        try:
            owned.extend((tavus, item) for item in await tavus.list_active())
        except _IncompleteListingError as exc:
            owned.extend((tavus, item) for item in exc.items)
            errors.append(str(exc))
        except Exception as exc:  # noqa: BLE001 - Anam results are still reported
            errors.append(f"tavus listing: {type(exc).__name__}")
    return owned, account_anam, errors


def _management_keys() -> dict[str, str]:
    keys: dict[str, str] = {}
    for name, spec in _PROVIDERS.items():
        if key := os.environ.get(spec.key_env, "").strip():
            keys[name] = key
        else:
            print(f"{name.title()}: skipped ({spec.key_env} not set)")
    if not keys:
        print(
            "No provider API keys set. Set ANAM_API_KEY or TAVUS_API_KEY to continue.",
            file=sys.stderr,
        )
    return keys


def _report_errors(errors: list[str]) -> None:
    for error in errors:
        print(f"  INCOMPLETE - {error} failed")
    if errors:
        print("Results are incomplete; check the provider dashboards.")


async def status(client: httpx.AsyncClient | None = None) -> int:
    """Print this SDK's open Anam and Tavus session counts using environment keys.

    Other apps' sessions on a shared account are not counted, except in the
    account-wide Anam figure, which is shown separately for information.
    Returns 0, or 2 when no keys are set or a provider could not be listed.
    """
    if not (keys := _management_keys()):
        return 2
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=10)
    try:
        owned, account_anam, errors = await _owned_sessions(http, keys)
        counts = [
            f"{name.title()} active: {sum(a.name == name for a, _ in owned)}" for name in keys
        ]
        print("Ours - " + "; ".join(counts))
        if account_anam is not None:
            print(f"Anam account-wide active (all apps): {account_anam}")
        _report_errors(errors)
        return 2 if errors else 0
    finally:
        if owns_client:
            await http.aclose()


def _print_sessions(owned: list[_OwnedSession]) -> None:
    for adapter, item in owned:
        print(f"  {adapter.name} {item['provider_session_id']} ({item['session_id']})")
    print(f"SDK sessions open: {len(owned)}")


def _report_listing_only(errors: list[str]) -> int:
    print("Pass --yes to end these sessions.")
    _report_errors(errors)
    return 2 if errors else 1


async def _list_sessions() -> int:
    """List this SDK's open sessions; exit 0, or 2 when a provider could not be listed."""
    if not (keys := _management_keys()):
        return 2
    async with httpx.AsyncClient(timeout=10) as http:
        owned, _, errors = await _owned_sessions(http, keys)
    _print_sessions(owned)
    _report_errors(errors)
    return 2 if errors else 0


async def kill_all(
    yes: bool = False,
    client: httpx.AsyncClient | None = None,
    *,
    isatty: Callable[[], bool] = sys.stdin.isatty,
    input_fn: Callable[[str], str] = input,
) -> int:
    """End every SDK-owned open session on the configured keys, across all deployments.

    Without ``yes``, prompt on a terminal and list only on non-interactive stdin.
    Exit 1 on decline or a successful non-interactive listing, and 2 on partial cleanup
    or an incomplete listing, or when no provider API key is set.
    """
    if not (keys := _management_keys()):
        return 2
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=10)
    try:
        owned, _, errors = await _owned_sessions(http, keys)
        _print_sessions(owned)
        if not yes:
            if not isatty():
                print(
                    "DEPRECATED: 'kill-all' without --yes only lists sessions; use "
                    "'ixylor-persona list'. In the next release it will require --yes when "
                    "not run interactively.",
                    file=sys.stderr,
                )
                return _report_listing_only(errors)
            if not owned:
                _report_errors(errors)
                return 2 if errors else 0
            try:
                answer = input_fn(f"End {len(owned)} session(s)? [y/N] ")
            except EOFError:
                answer = ""
            if answer.strip().lower() not in {"y", "yes"}:
                print("Aborted.")
                _report_errors(errors)
                return 1
        failures = 0
        for adapter, item in owned:
            try:
                await adapter.stop(str(item["provider_session_id"]))
            except Exception as exc:  # noqa: BLE001 - keep ending the remaining sessions
                failures += 1
                print(f"  failed to end {item['provider_session_id']}: {type(exc).__name__}")
        print(f"Ended: {len(owned) - failures}; failed: {failures}")
        _report_errors(errors)
        return 0 if failures == 0 and not errors else 2
    finally:
        if owns_client:
            await http.aclose()


def main(argv: Sequence[str] | None = None) -> None:
    """Run the ixylor-persona command line interface."""
    parser = argparse.ArgumentParser(prog="ixylor-persona")
    env_help = "Load environment variables from PATH (default: .env in the current directory)"
    parser.add_argument("--env-file", type=Path, metavar="PATH", help=env_help)
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser("setup", help="Register deployment resources for Anam and Tavus")
    command.add_argument("--personas")
    command.add_argument("--public-base-url", required=True)
    command.add_argument("--prefix", default="/persona")
    command.add_argument("--dry-run", action="store_true")
    command.add_argument("--wait-seconds", type=float, default=60)
    command.add_argument(
        "--replace",
        action="store_true",
        help="Update the registered Anam LLM and Tavus PALs in place (new ones only if missing)",
    )
    check = commands.add_parser("check", help="Check the deployment without starting a session")
    check.add_argument("--public-base-url")
    check.add_argument("--prefix", default="/persona")
    check.add_argument("--brain", action="store_true")
    check.add_argument(
        "--verify-brain-secret",
        action="store_true",
        help="Also verify the configured secret against the specified HTTPS deployment.",
    )
    list_help = "List this SDK's open sessions"
    kill_help = "End this SDK's open sessions (asks first; --yes to skip)"
    listing = commands.add_parser("list", help=list_help, description=list_help)
    kill = commands.add_parser("kill-all", help=kill_help, description=kill_help)
    kill.add_argument("--yes", action="store_true")
    status_command = commands.add_parser("status", help="Show this SDK's open sessions")
    export = commands.add_parser("export-contracts", help="Write JSON schemas")
    export.add_argument("directory")
    for subcommand in (command, check, listing, kill, status_command, export):
        subcommand.add_argument(
            "--env-file", type=Path, metavar="PATH", default=argparse.SUPPRESS, help=env_help
        )
    args = parser.parse_args(argv)
    try:
        _load_env(args.env_file or Path(".env"))
    except FileNotFoundError as exc:
        if args.env_file is not None:
            parser.error(str(exc))
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    if args.command == "setup":
        try:
            asyncio.run(setup(args))
        except httpx.HTTPStatusError:
            raise SystemExit(2) from None
        except httpx.RequestError as exc:
            print(str(exc), file=sys.stderr)
            raise SystemExit(2) from None
    elif args.command == "check":

        async def check_deployment() -> int:
            async with httpx.AsyncClient(timeout=10) as http:
                return await _check(args, http)

        raise SystemExit(asyncio.run(check_deployment()))
    elif args.command == "status":
        code = asyncio.run(status())
        if code:
            raise SystemExit(code)
    elif args.command == "list":
        raise SystemExit(asyncio.run(_list_sessions()))
    elif args.command == "kill-all":
        raise SystemExit(asyncio.run(kill_all(args.yes)))
    else:
        from .contracts import export_contracts

        export_contracts(args.directory)
