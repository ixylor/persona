"""Persona provider setup command."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
from collections.abc import Sequence
from urllib.parse import urlsplit

import httpx

from .config import Persona, load_personas, voice_parity_issues
from .providers.anam import AnamAdapter
from .providers.tavus import TavusAdapter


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
    """
    _require_https(args.public_base_url)
    personas = load_personas(args.personas)
    _check_voices(personas)
    base = args.public_base_url.rstrip("/") + args.prefix
    secret = os.environ.get("PERSONA_BRAIN_SECRET", "")
    anam_key = os.environ.get("ANAM_API_KEY", "")
    tavus_key = os.environ.get("TAVUS_API_KEY", "")
    replace = bool(getattr(args, "replace", False))
    if not args.dry_run and not secret.strip():
        # A resource registered without the secret could never call the brain.
        raise SystemExit("PERSONA_BRAIN_SECRET must be set before registering provider resources")
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=10)
    try:
        existing_llm = os.environ.get("ANAM_LLM_ID")
        if any("anam" in p.failover.order for p in personas) and existing_llm and not replace:
            # Reused as-is: it still calls the URL and secret it was registered with.
            print(f"ANAM_LLM_ID={existing_llm} kept (set; pass --replace to register a new one)")
        elif any("anam" in p.failover.order for p in personas):
            llm_body = {
                "displayName": "Ixylor Persona Brain",
                "llmFormat": "openai",
                "urls": [{"url": base + "/brain"}],
                "modelName": "ixylor-persona-brain",
                "secret": secret,
            }
            if args.dry_run:
                print(
                    "POST https://api.anam.ai/v1/llms " + json.dumps({**llm_body, "secret": "***"})
                )
            else:
                response = await http.post(
                    "https://api.anam.ai/v1/llms",
                    json=llm_body,
                    headers={"Authorization": f"Bearer {anam_key}"},
                )
                response.raise_for_status()
                print("ANAM_LLM_ID=" + str(response.json()["id"]))
        tavus = TavusAdapter(
            tavus_key,
            secret,
            os.environ.get("PERSONA_TAVUS_CALLBACK_SECRET", ""),
            args.public_base_url,
            args.prefix,
            http,
        )
        for persona in personas:
            cfg = persona.providers.tavus
            if cfg is None or "tavus" not in persona.failover.order:
                continue
            if cfg.pal_id and not replace:
                print(
                    f"{persona.name} PAL_ID={cfg.pal_id} kept "
                    "(in the persona file; pass --replace to register a new one)"
                )
                continue
            body = tavus.pal_body(persona)
            if args.dry_run:
                layers = body["layers"]
                if isinstance(layers, dict) and isinstance(layers.get("llm"), dict):
                    layers["llm"]["api_key"] = "***"
                if isinstance(layers, dict) and "api_key" in layers.get("tts", {}):
                    layers["tts"]["api_key"] = "***"
                print("POST https://tavusapi.com/v2/pals " + json.dumps(body))
            else:
                print(f"{persona.name} PAL_ID=" + await tavus.create_pal(persona))
    finally:
        if owns_client:
            await http.aclose()


async def _owned_sessions(
    http: httpx.AsyncClient,
) -> tuple[list[tuple[AnamAdapter | TavusAdapter, dict[str, object]]], int | None, list[str]]:
    """Collect this SDK's own open sessions, Anam's account-wide count and listing failures.

    Providers are isolated: a failure listing one provider is reported and the other
    provider is still listed (and, for ``kill-all``, still cleaned up).
    """
    owned: list[tuple[AnamAdapter | TavusAdapter, dict[str, object]]] = []
    account_anam: int | None = None
    errors: list[str] = []
    if key := os.environ.get("ANAM_API_KEY"):
        anam = AnamAdapter(key, "", http, api_key_id=os.environ.get("ANAM_API_KEY_ID") or None)
        try:
            account_anam = await anam.account_active_count()
        except Exception as exc:  # noqa: BLE001 - informational figure only
            errors.append(f"anam account count: {type(exc).__name__}")
        try:
            owned.extend((anam, item) for item in await anam.list_active())
        except Exception as exc:  # noqa: BLE001 - Tavus is still listed
            errors.append(f"anam listing: {type(exc).__name__}")
    if key := os.environ.get("TAVUS_API_KEY"):
        tavus = TavusAdapter(key, "", "", "https://localhost", client=http)
        try:
            owned.extend((tavus, item) for item in await tavus.list_active())
        except Exception as exc:  # noqa: BLE001 - Anam results are still reported
            errors.append(f"tavus listing: {type(exc).__name__}")
    return owned, account_anam, errors


def _report_errors(errors: list[str]) -> None:
    for error in errors:
        print(f"  INCOMPLETE - {error} failed")
    if errors:
        print("Results are incomplete; check the provider dashboards.")


async def status(client: httpx.AsyncClient | None = None) -> int:
    """Print this SDK's open Anam and Tavus session counts using environment keys.

    Other apps' sessions on a shared account are not counted, except in the
    account-wide Anam figure, which is shown separately for information.
    Returns 0, or 2 when a provider could not be listed (results incomplete).
    """
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=10)
    try:
        owned, account_anam, errors = await _owned_sessions(http)
        anam_count = sum(1 for adapter, _ in owned if adapter.name == "anam")
        tavus_count = sum(1 for adapter, _ in owned if adapter.name == "tavus")
        print(f"Ours - Anam active: {anam_count}; Tavus active: {tavus_count}")
        if account_anam is not None:
            print(f"Anam account-wide active (all apps): {account_anam}")
        _report_errors(errors)
        return 2 if errors else 0
    finally:
        if owns_client:
            await http.aclose()


async def kill_all(yes: bool = False, client: httpx.AsyncClient | None = None) -> int:
    """End every open session this SDK provably created; never other apps' sessions.

    Without ``yes`` it only lists what would be ended (exit 1). Exit 2 when any listing
    or stop failed; every other session is still attempted. Note that sessions of other
    servers running this SDK with the same keys are also this SDK's sessions.
    """
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=10)
    try:
        owned, _, errors = await _owned_sessions(http)
        for adapter, item in owned:
            print(f"  {adapter.name} {item['provider_session_id']} ({item['session_id']})")
        print(f"SDK sessions open: {len(owned)}")
        if not yes:
            print("Pass --yes to end these sessions.")
            _report_errors(errors)
            return 2 if errors else 1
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
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser("setup", help="Register Anam LLM and Tavus PALs")
    command.add_argument("--personas", required=True)
    command.add_argument("--public-base-url", required=True)
    command.add_argument("--prefix", default="/persona")
    command.add_argument("--dry-run", action="store_true")
    command.add_argument(
        "--replace",
        action="store_true",
        help="Register new resources even when ANAM_LLM_ID or a pal_id is already set",
    )
    kill = commands.add_parser("kill-all", help="End this SDK's open sessions only")
    kill.add_argument("--yes", action="store_true")
    commands.add_parser("status", help="Show this SDK's open sessions")
    export = commands.add_parser("export-contracts", help="Write JSON schemas")
    export.add_argument("directory")
    args = parser.parse_args(argv)
    if args.command == "setup":
        asyncio.run(setup(args))
    elif args.command == "status":
        code = asyncio.run(status())
        if code:
            raise SystemExit(code)
    elif args.command == "kill-all":
        raise SystemExit(asyncio.run(kill_all(args.yes)))
    else:
        from .contracts import export_contracts

        export_contracts(args.directory)
