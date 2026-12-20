"""Persona provider setup and session management commands."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
from collections.abc import Callable, Sequence
from pathlib import Path
from urllib.parse import quote, urlsplit

import httpx

from .config import (
    Persona,
    _parse_provider_order,
    _read_personas,
    _resolve_order,
    _validate_provider_order,
    env_settings,
    voice_parity_issues,
)
from .providers.anam import AnamAdapter
from .providers.base import _write_resource
from .providers.registry import _PROVIDERS
from .providers.tavus import _PALS_URL, TavusAdapter, _pal_patch

_OwnedSession = tuple[AnamAdapter | TavusAdapter, dict[str, object]]
_ANAM_LLMS_URL = "https://api.anam.ai/v1/llms"
_ENV_LINE = re.compile(r"\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)")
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


def _require_https(url: str) -> None:
    """Providers call these URLs: Anam requires HTTPS for new LLM URLs, Tavus for callbacks."""
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname:
        raise SystemExit(f"--public-base-url must be an HTTPS URL with a host, got {url!r}")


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


async def setup(args: argparse.Namespace, client: httpx.AsyncClient | None = None) -> None:
    """Register custom LLM and PAL resources, or print masked requests.

    Refuses non-HTTPS public URLs, impossible voice parity (Fish on Tavus) and private Tavus
    voices whose key variable is unset, before any provider call.
    Live setup filters inherited orders to providers with API keys.
    """
    _require_https(args.public_base_url)
    env = env_settings()
    env_order = env["provider_order"]
    default_order = _validate_provider_order(
        _parse_provider_order(env_order) if env_order is not None else None, None
    )
    base = args.public_base_url.rstrip("/") + args.prefix
    secret = os.environ.get("PERSONA_BRAIN_SECRET", "")
    keys = {name: (env[spec.key_setting] or "").strip() for name, spec in _PROVIDERS.items()}
    configured = tuple(name for name in default_order if keys[name])
    missing: set[str] = set()

    def resolve_for_setup(persona: Persona) -> Persona:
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

    personas = _read_personas(args.personas, resolve_for_setup)
    replace = bool(getattr(args, "replace", False))
    if not args.dry_run and not secret.strip():
        missing.add("PERSONA_BRAIN_SECRET")
    if missing:
        raise SystemExit(
            "Setup requires these environment variables: " + ", ".join(sorted(missing))
        )
    _check_voices(personas)
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=10)
    try:
        existing_llm = os.environ.get("ANAM_LLM_ID")
        uses_anam = any("anam" in (p.failover.order or ()) for p in personas)
        if uses_anam and existing_llm and not replace:
            # Reused as-is: it still calls the URL and secret it was registered with.
            print(f"ANAM_LLM_ID={existing_llm} kept (set; pass --replace to update it)")
        elif uses_anam:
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
            if cfg is None or "tavus" not in (persona.failover.order or ()):
                continue
            if cfg.pal_id and not replace:
                print(
                    f"{persona.name} PAL_ID={cfg.pal_id} kept "
                    "(in the persona file; pass --replace to update it)"
                )
                continue
            if args.dry_run:
                _preview_pal(tavus, persona, cfg.pal_id)
            elif cfg.pal_id and await tavus.update_pal(cfg.pal_id, persona):
                print(f"{persona.name} PAL_ID={cfg.pal_id} updated")
            else:
                print(f"{persona.name} PAL_ID=" + await tavus.create_pal(persona))
    finally:
        if owns_client:
            await http.aclose()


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
    response = await _write_resource(http, method, url, body, headers, allow_missing=bool(llm_id))
    if llm_id and response.status_code != 404:
        print(f"ANAM_LLM_ID={llm_id} updated")
        return
    if llm_id:
        response = await _write_resource(http, "POST", _ANAM_LLMS_URL, body, headers)
    print("ANAM_LLM_ID=" + str(response.json()["id"]))


def _preview_pal(tavus: TavusAdapter, persona: Persona, pal_id: str | None) -> None:
    body = tavus.pal_body(persona)
    layers = body["layers"]
    if isinstance(layers, dict) and isinstance(layers.get("llm"), dict):
        layers["llm"]["api_key"] = "***"
    if isinstance(layers, dict) and "api_key" in layers.get("tts", {}):
        layers["tts"]["api_key"] = "***"
    if pal_id:
        print(f"PATCH {_PALS_URL}/{quote(pal_id, safe='')} " + json.dumps(_pal_patch(body)))
    else:
        print(f"POST {_PALS_URL} " + json.dumps(body))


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
        except Exception as exc:  # noqa: BLE001 - Tavus is still listed
            errors.append(f"anam listing: {type(exc).__name__}")
    if key := keys.get("tavus"):
        tavus = TavusAdapter(key, "", "", "https://localhost", client=http)
        try:
            owned.extend((tavus, item) for item in await tavus.list_active())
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
    command = commands.add_parser("setup", help="Register Anam LLM and Tavus PALs")
    command.add_argument("--personas", required=True)
    command.add_argument("--public-base-url", required=True)
    command.add_argument("--prefix", default="/persona")
    command.add_argument("--dry-run", action="store_true")
    command.add_argument(
        "--replace",
        action="store_true",
        help="Update the registered Anam LLM and Tavus PALs in place (new ones only if missing)",
    )
    list_help = "List this SDK's open sessions"
    kill_help = "End this SDK's open sessions (asks first; --yes to skip)"
    listing = commands.add_parser("list", help=list_help, description=list_help)
    kill = commands.add_parser("kill-all", help=kill_help, description=kill_help)
    kill.add_argument("--yes", action="store_true")
    status_command = commands.add_parser("status", help="Show this SDK's open sessions")
    export = commands.add_parser("export-contracts", help="Write JSON schemas")
    export.add_argument("directory")
    for subcommand in (command, listing, kill, status_command, export):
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
        asyncio.run(setup(args))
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
