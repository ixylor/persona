"""Tavus PAL and conversation REST adapter."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import sqlite3
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping
from datetime import datetime, timedelta
from typing import Literal
from urllib.parse import quote

import httpx

from .._diagnostics import _https_base
from .._errors import (
    PersonaConfigError,
    SessionStartError,
    _DeadlineReachedError,
    _definite_rejection,
    _unauthorized,
)
from .._ownership import owned_tavus, owned_tavus_mark, parse_time
from ..config import Persona, TavusConfig
from ..marker import make_marker, placeholder
from ..models import Session, TranscriptTurn, utcnow
from ..store import InMemoryStore, _TavusPalStore
from .base import AmbiguousStartError, _IncompleteListingError, _read_resource, _write_resource

_PALS_URL = "https://tavusapi.com/v2/pals"
_CONVERSATIONS_URL = "https://tavusapi.com/v2/conversations"
_MIN_PROVIDER_SECONDS = 15
_RUNTIME_PREFIX = "ixylor-persona-runtime-"
_MAX_LIST_PAGES = 50
_MAX_RUNTIME_TASKS = 32
_RUNTIME_TIMEOUT_SECONDS = 120
_log = logging.getLogger(__name__)


class _PalStartCancelled(asyncio.CancelledError):
    """A runtime PAL lookup was cancelled before any conversation POST."""


def _pal_brain_url(data: object) -> object:
    layers = data.get("layers") if isinstance(data, dict) else None
    llm = layers.get("llm") if isinstance(layers, dict) else None
    return llm.get("base_url") if isinstance(llm, dict) else None


def _valid_id(value: object) -> bool:
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) is not None


def _pal_create_error(status: int) -> SessionStartError | None:
    if status == 404:
        status = 400  # A create endpoint answering 404 rejected the request itself.
    error = _definite_rejection("tavus", status, "pal", "providers.tavus")
    if error is not None and error.code == "tavus_pal_invalid":
        return SessionStartError(
            "tavus_pal_invalid",
            "Tavus rejected the runtime PAL settings.",
            provider="tavus",
            field="providers.tavus",
        )
    return error


def _pal_cache_error() -> SessionStartError:

    return SessionStartError(
        "tavus_pal_cache_unavailable",
        "The Tavus PAL cache is temporarily unavailable.",
        provider="tavus",
        http_status=503,
    )


def _owned_pal(data: object) -> bool:
    if not isinstance(data, dict) or not isinstance(layers := data.get("layers"), dict):
        return False
    llm = layers.get("llm")
    return (
        isinstance(llm, dict)
        and llm.get("model") == "ixylor-persona-brain"
        and isinstance(base := llm.get("base_url"), str)
        and base.endswith("/brain/v1")
    )


def _pal_patch(body: dict[str, object]) -> list[dict[str, object]]:
    return [{"op": "replace", "path": f"/{key}", "value": value} for key, value in body.items()]


class TavusAdapter:
    """Create Tavus PALs and conversations and stop them."""

    name: Literal["tavus"] = "tavus"

    def __init__(
        self,
        api_key: str,
        brain_secret: str,
        callback_secret: str,
        public_base_url: str,
        prefix: str = "/persona",
        client: httpx.AsyncClient | None = None,
        dev_mode: bool = False,
        *,
        env: Mapping[str, str] | None = None,
        default_pal_id: str | None = None,
        pal_store: _TavusPalStore | None = None,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._key = api_key
        self._brain_secret = brain_secret
        self._callback_secret = callback_secret
        self._public_base_url = public_base_url
        self._prefix = prefix
        self._base = public_base_url.rstrip(":/") + prefix
        self._owns_client = client is None
        self._client = client or httpx.AsyncClient(base_url="https://tavusapi.com/v2", timeout=10)
        self._dev_mode = dev_mode
        self._env: Mapping[str, str] = os.environ if env is None else env
        self._default_pal_id = default_pal_id
        self._pal_store = pal_store if pal_store is not None else InMemoryStore()
        self._pal_tasks: dict[str, asyncio.Task[str]] = {}
        self._closing = False
        self._proven_pals: OrderedDict[str, tuple[str, datetime]] = OrderedDict()
        self._clock = clock or utcnow

    async def aclose(self) -> None:
        """Close the HTTP client if this adapter created it; a caller-owned client is kept."""
        self._closing = True
        tasks = tuple(self._pal_tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if self._owns_client:
            await self._client.aclose()

    @property
    def _headers(self) -> dict[str, str]:
        return {"x-api-key": self._key}

    async def _get_pal(self, pal_id: str) -> httpx.Response:
        return await _read_resource(self._client, _PALS_URL, pal_id, self._headers)

    async def _get_face(self, face_id: str) -> httpx.Response:
        return await _read_resource(
            self._client, "https://tavusapi.com/v2/replicas", face_id, self._headers
        )

    async def _test_conversation(
        self, face_id: str, pal_id: str, language: str | None = None
    ) -> httpx.Response:
        body: dict[str, object] = {"face_id": face_id, "pal_id": pal_id, "test_mode": True}
        if language:
            body["properties"] = {"languages": [language]}
        return await self._client.post(
            _CONVERSATIONS_URL,
            headers=self._headers,
            json=body,
            follow_redirects=False,
        )

    def pal_body(self, persona: Persona) -> dict[str, object]:
        """Build the full-mode PAL with external LLM."""
        cfg = persona.providers.tavus
        if cfg is None:
            raise ValueError("providers.tavus missing")
        return self._pal_body(cfg, persona.name)

    def _pal_body(self, cfg: TavusConfig, name: str) -> dict[str, object]:
        layers: dict[str, object] = {
            "llm": {
                "model": "ixylor-persona-brain",
                "base_url": self._base + "/brain/v1",
                "api_key": self._brain_secret,
                "speculative_inference": False,
            },
            "perception": {"perception_model": cfg.perception},
            "conversational_flow": {"turn_taking_patience": cfg.turn_taking_patience},
        }
        if voice := cfg.tts:
            tts = {"tts_engine": voice.engine, "external_voice_id": voice.external_voice_id}
            if voice.model:
                tts["tts_model_name"] = voice.model
            if voice.api_key_env:
                key = self._env.get(voice.api_key_env, "")
                if not key.strip():
                    raise ValueError(f"{voice.api_key_env} is not set (providers.tavus.tts)")
                tts["api_key"] = key
            layers["tts"] = tts
        return {
            "pal_name": name,
            "pipeline_mode": "full",
            "system_prompt": "You are a voice avatar. Replies are generated externally.",
            "default_face_id": cfg.face_id,
            "layers": layers,
        }

    async def create_pal(self, persona: Persona) -> str:
        """Register a PAL and return its id."""
        return await self._create_pal(self.pal_body(persona))

    async def _create_pal(self, body: dict[str, object]) -> str:
        response = await _write_resource(self._client, "POST", _PALS_URL, body, self._headers)
        data = response.json()
        pal_id = data.get("pal_id") if isinstance(data, dict) else None
        if not isinstance(pal_id, str) or not _valid_id(pal_id):
            raise ValueError("Tavus create PAL returned no pal_id")
        return pal_id

    async def update_pal(self, pal_id: str, persona: Persona) -> bool:
        """Update the PAL in place and return False if it no longer exists."""
        return await self._update_pal(pal_id, self.pal_body(persona))

    async def _update_pal(self, pal_id: str, body: dict[str, object]) -> bool:
        existing = await self._get_pal(pal_id)
        if existing.status_code == 404:
            return False
        existing.raise_for_status()
        try:
            owned = _owned_pal(existing.json())
        except ValueError:
            owned = False
        if not owned:
            raise ValueError(
                f"Cannot replace Tavus PAL {pal_id!r}: SDK ownership could not be verified"
            )
        response = await _write_resource(
            self._client,
            "PATCH",
            f"{_PALS_URL}/{quote(pal_id, safe='')}",
            _pal_patch(body),
            self._headers,
            allow_missing=True,
        )
        return response.status_code != 404

    def conversation_body(
        self, session: Session, persona: Persona, pal_id: str
    ) -> dict[str, object]:
        """Build the Tavus conversation request."""
        cfg = persona.providers.tavus
        if cfg is None:
            raise ValueError("providers.tavus missing")
        properties: dict[str, object] = {
            "max_call_duration": persona.max_session_seconds,
            "participant_left_timeout": 0,
            "participant_absent_timeout": 60,
        }
        if language := persona._language_code:
            properties["languages"] = [language]
        body: dict[str, object] = {
            "pal_id": pal_id,
            "face_id": cfg.face_id,
            "conversation_name": session.id,
            # Tavus appends this context to the PAL's prompt. A hosted PAL generates replies
            # itself, so it gets the ownership marker and the language, never the placeholder.
            "conversational_context": persona._with_language(
                make_marker(session.id, session.attempt_key())
            )
            if persona._brain_mode("tavus") == "provider"
            else placeholder(session.id, session.attempt_key()),
            "require_auth": True,
            # Private room: one human plus the face; nobody else can join with the link.
            "max_participants": 2,
            "properties": properties,
        }
        if self._public_base_url and self._callback_secret:
            body["callback_url"] = self._base + "/webhooks/tavus"
            body["callback_secret"] = self._callback_secret
        if persona.greeting:
            body["custom_greeting"] = persona.greeting
        if self._dev_mode:
            body["test_mode"] = True
        return body

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        """Create a browser-joinable conversation."""
        cfg = persona.providers.tavus
        if cfg is None or not (cfg.pal_id or self._default_pal_id):
            raise ValueError("providers.tavus.pal_id missing; run ixylor-persona setup")
        if cfg.pal_id:
            return await self._start_conversation(session, persona, cfg.pal_id)
        assert self._default_pal_id is not None
        if not self._needs_runtime_pal(persona):
            return await self._start_conversation(session, persona, self._default_pal_id)
        credentials, _ = await self._start_runtime(session, persona, self._clock)
        return credentials

    async def _start_runtime(
        self, session: Session, persona: Persona, clock: Callable[[], datetime]
    ) -> tuple[dict[str, str], int]:
        cfg = persona.providers.tavus
        assert cfg is not None  # Only called for a Tavus persona needing a runtime PAL.

        conversation_started = False
        try:
            async with asyncio.timeout(persona.failover.start_timeout_ms / 1000):
                pal_id = await self._runtime_pal(cfg)
                seconds = persona.max_session_seconds
                if session.deadline_at is not None:
                    seconds = min(seconds, int((session.deadline_at - clock()).total_seconds()))
                if seconds < _MIN_PROVIDER_SECONDS:
                    raise _DeadlineReachedError()
                conversation_started = True
                adjusted = persona.model_copy(update={"max_session_seconds": seconds})
                return await self._start_conversation(session, adjusted, pal_id), seconds
        except TimeoutError as exc:
            if conversation_started:
                raise AmbiguousStartError("Tavus create exceeded the start timeout") from exc
            raise
        except asyncio.CancelledError as exc:
            if not conversation_started:
                raise _PalStartCancelled() from exc
            raise

    def _needs_runtime_pal(self, persona: Persona) -> bool:
        cfg = persona.providers.tavus
        return bool(cfg and not cfg.pal_id and cfg._has_runtime_settings())

    def _runtime_body(self, cfg: TavusConfig) -> tuple[str, str, dict[str, object]]:
        try:
            _https_base(self._public_base_url, self._prefix)
        except ValueError:
            raise PersonaConfigError(
                "public_base_url", "Runtime PALs require a public HTTPS URL.", "tavus"
            ) from None
        if (
            not self._brain_secret.strip()
            or not self._callback_secret.strip()
            or len(self._callback_secret.encode()) > 256
        ):
            raise PersonaConfigError(
                "providers.tavus",
                "Runtime PALs require a brain secret and a 1..256-byte callback secret.",
                "tavus",
            )
        try:
            body = self._pal_body(cfg, "")
        except ValueError:
            raise PersonaConfigError(
                "providers.tavus.tts.api_key_env",
                "The configured Tavus voice key is missing.",
                "tavus",
            ) from None
        # Request-time faces and greetings live on the conversation. Tavus requires a
        # default face on create, but that field does not affect the reused PAL's layers.
        content = json.dumps([self._default_pal_id, self._key, body["layers"]], sort_keys=True)
        digest = hashlib.sha256(content.encode()).hexdigest()
        name = f"{_RUNTIME_PREFIX}{digest[:20]}"
        body["pal_name"] = name
        return digest, name, body

    async def _runtime_pal(
        self, cfg: TavusConfig, *, verify: Callable[[str], Awaitable[None]] | None = None
    ) -> str:
        digest, name, body = self._runtime_body(cfg)
        task = self._pal_tasks.get(digest)
        if task is None:
            if self._closing or len(self._pal_tasks) >= _MAX_RUNTIME_TASKS:
                raise TimeoutError("Tavus runtime PAL resolution is unavailable")
            # Shared by every caller with these settings, so it never depends on one caller's
            # check level: each caller verifies the result separately below.
            task = asyncio.create_task(self._resolve_runtime_pal(digest, name, body))
            self._pal_tasks[digest] = task

            def resolved(done: asyncio.Task[str]) -> None:
                del self._pal_tasks[digest]
                if not done.cancelled() and (error := done.exception()) is not None:
                    _log.warning(
                        "pal.resolution_failed",
                        extra={"provider": "tavus", "error_class": type(error).__name__},
                    )

            task.add_done_callback(resolved)
        pal_id = await asyncio.shield(task)
        if verify is not None:
            await verify(pal_id)
        return pal_id

    async def _resolve_runtime_pal(
        self,
        digest: str,
        name: str,
        body: dict[str, object],
    ) -> str:
        async with asyncio.timeout(_RUNTIME_TIMEOUT_SECONDS):
            proven = self._proven_pals.get(digest)
            pal_id = proven[0] if proven and proven[1] > self._clock() else None
            if pal_id is None:
                try:
                    pals = await self._pal_store.load_tavus_pals()
                except (OSError, sqlite3.Error) as exc:
                    raise _pal_cache_error() from exc
                if cached := pals.get(digest):
                    pal_id = cached if await self._verify_runtime_pal(cached, name) else None
                if pal_id is None:
                    pal_id = await self._find_runtime_pal(name)
                if pal_id is None:
                    try:
                        pal_id = await self._create_pal(body)
                    except httpx.HTTPStatusError as exc:
                        raise _pal_create_error(exc.response.status_code) or exc from None
            try:
                await self._pal_store.save_tavus_pal(digest, pal_id)
            except (OSError, sqlite3.Error) as exc:
                raise _pal_cache_error() from exc
            if proven is None or proven[1] <= self._clock() or proven[0] != pal_id:
                self._proven_pals[digest] = (pal_id, self._clock() + timedelta(minutes=10))
            self._proven_pals.move_to_end(digest)
            if len(self._proven_pals) > 128:
                self._proven_pals.popitem(last=False)
            return pal_id

    async def _verify_runtime_pal(self, pal_id: str, name: str) -> bool:
        if not _valid_id(pal_id):
            raise ValueError("Invalid cached Tavus PAL ID")
        response = await self._get_pal(pal_id)
        if response.status_code in (400, 404):
            return False
        if response.status_code in (401, 403):
            raise _unauthorized("tavus")
        response.raise_for_status()

        try:
            data = response.json()
        except ValueError:
            data = None
        if _pal_brain_url(data) != self._base + "/brain/v1":
            raise SessionStartError(
                "tavus_pal_foreign",
                "The Tavus PAL does not use this deployment's brain.",
                provider="tavus",
                field="providers.tavus.pal_id",
            )
        if not isinstance(data, dict) or data.get("pal_name") != name or not _owned_pal(data):
            raise SessionStartError(
                "tavus_pal_unowned",
                "Cannot reuse Tavus PAL: SDK ownership could not be verified.",
                provider="tavus",
                field="providers.tavus.pal_id",
            )
        return True

    async def _find_runtime_pal(self, name: str) -> str | None:
        seen = 0
        try:
            for page in range(1, _MAX_LIST_PAGES + 1):
                response = await self._client.get(
                    _PALS_URL,
                    params={"limit": 100, "page": page},
                    headers=self._headers,
                    follow_redirects=False,
                )
                response.raise_for_status()
                data = response.json()
                entries = data.get("data") if isinstance(data, dict) else None
                if not isinstance(entries, list):
                    raise TypeError("Invalid Tavus PAL list")
                for entry in entries:
                    if isinstance(entry, dict) and entry.get("pal_name") == name:
                        pal_id = entry.get("pal_id")
                        if (
                            isinstance(pal_id, str)
                            and _valid_id(pal_id)
                            and await self._verify_runtime_pal(pal_id, name)
                        ):
                            return pal_id
                seen += len(entries)
                total = data.get("total_count")
                if not entries or not isinstance(total, int) or seen >= total:
                    break
        except (httpx.HTTPError, TypeError, ValueError):
            _log.warning("Could not list Tavus PALs for runtime reuse")
        return None

    async def _start_conversation(
        self, session: Session, persona: Persona, pal_id: str
    ) -> dict[str, str]:
        body = self.conversation_body(session, persona, pal_id)
        try:
            response = await self._client.post(
                _CONVERSATIONS_URL, json=body, headers=self._headers, follow_redirects=False
            )
            response.raise_for_status()
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
            raise  # no request was dispatched
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code in (400, 401, 402, 403, 404, 422, 429):
                raise  # Tavus explicitly refused the create
            raise AmbiguousStartError("Tavus create outcome unknown") from exc
        except Exception as exc:  # an unexpected failure may follow dispatch
            raise AmbiguousStartError("Tavus create outcome unknown") from exc
        try:
            data = response.json()
        except ValueError as exc:
            raise AmbiguousStartError("Tavus create returned invalid JSON") from exc
        conversation_id = data.get("conversation_id") if isinstance(data, dict) else None
        if not isinstance(conversation_id, str) or not _valid_id(conversation_id):
            raise AmbiguousStartError("Tavus create returned no conversation_id")
        # The id is known from here on: report it with any later failure so it gets stopped.
        room_url = data.get("conversation_url")
        token = data.get("meeting_token")
        if not isinstance(room_url, str) or not room_url or not isinstance(token, str) or not token:
            raise AmbiguousStartError(
                "Tavus create returned incomplete credentials", conversation_id
            )
        return {
            "type": "tavus",
            "conversation_id": conversation_id,
            "room_url": room_url,
            "meeting_token": token,
        }

    async def stop(self, provider_session_id: str) -> None:
        """End a billable Tavus conversation."""
        response = await self._client.post(
            f"https://tavusapi.com/v2/conversations/{provider_session_id}/end",
            headers=self._headers,
        )
        if response.status_code == 404:
            return
        if response.status_code == 400:
            status = await _read_resource(
                self._client, _CONVERSATIONS_URL, provider_session_id, self._headers
            )
            if status.status_code == 404:
                return
            if status.is_success:
                data = status.json()
                if isinstance(data, dict) and data.get("status") == "ended":
                    return
        response.raise_for_status()

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        """Ask Tavus whether a conversation carries both SDK ownership marks for ``session_id``."""
        response = await self._client.get(
            f"https://tavusapi.com/v2/conversations/{provider_session_id}",
            headers=self._headers,
        )
        if response.status_code == 404:
            return False
        response.raise_for_status()
        data = response.json()
        return isinstance(data, dict) and owned_tavus(data) == session_id

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        """Return the attempt key of a conversation proven ours for ``session_id``, else None."""
        response = await self._client.get(
            f"https://tavusapi.com/v2/conversations/{provider_session_id}",
            headers=self._headers,
        )
        if response.status_code == 404:
            return None
        response.raise_for_status()
        data = response.json()
        mark = owned_tavus_mark(data) if isinstance(data, dict) else None
        return mark[1] if mark is not None and mark[0] == session_id else None

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None:
        """Fetch a completed conversation transcript, if available."""
        response = await self._client.get(
            f"https://tavusapi.com/v2/conversations/{provider_session_id}",
            params={"verbose": "true"},
            headers=self._headers,
        )
        if response.status_code == 404:
            return None
        response.raise_for_status()
        data = response.json()
        turns: list[TranscriptTurn] = []
        for event in data.get("events", []):
            if event.get("event_type") != "application.transcription_ready":
                continue
            turns.extend(transcript_turns(event.get("properties", {}).get("transcript", [])))
        return turns

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]:
        """Classify Tavus REST failures."""
        if isinstance(
            exc, (TimeoutError, httpx.TimeoutException, httpx.NetworkError, AmbiguousStartError)
        ):
            return "failover"
        if isinstance(exc, httpx.HTTPStatusError):
            status = exc.response.status_code
            if (
                status in (402, 429)  # no credit left, or too many calls
                or status >= 500
                or (status == 400 and "maximum concurrent" in exc.response.text.lower())
            ):
                return "failover"
            if status in (400, 401, 403, 422):
                return "config"
        return "fatal"

    async def list_active(self, *, max_pages: int = _MAX_LIST_PAGES) -> list[dict[str, object]]:
        """List active Tavus conversations that this SDK provably created.

        Conversations of other apps on the same account are never returned.
        """
        owned: list[dict[str, object]] = []
        seen = 0
        for page in range(1, max_pages + 1):
            response = await self._client.get(
                "https://tavusapi.com/v2/conversations",
                params={"status": "active", "limit": 100, "page": page},
                headers=self._headers,
            )
            response.raise_for_status()
            data = response.json()
            entries = (
                data.get("data", data.get("conversations")) if isinstance(data, dict) else None
            )
            if not isinstance(entries, list):
                break
            seen += len(entries)
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                mark = owned_tavus_mark(entry)
                identifier = entry.get("conversation_id")
                if mark and _valid_id(identifier) and entry.get("status") != "ended":
                    owned.append(
                        {
                            "provider_session_id": identifier,
                            "session_id": mark[0],
                            "attempt_key": mark[1],
                            "created_at": parse_time(entry.get("created_at")),
                        }
                    )
            total = data.get("total_count")
            if type(total) is int and seen >= total >= 0:
                return owned
            if not entries or type(total) is not int:
                break
        raise _IncompleteListingError("Tavus", owned)


def transcript_turns(items: object) -> list[TranscriptTurn]:
    """Provider turns from a Tavus ``application.transcription_ready`` transcript list.

    Keeps Tavus's own ``timestamp``, ``seconds_from_start``, ``duration`` and
    ``inference_id`` as reconciliation data; entries of other roles are skipped.
    """
    turns: list[TranscriptTurn] = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content", "")
        if role not in ("user", "assistant") or not isinstance(content, str):
            continue
        meta: dict[str, object] = {}
        for key in ("timestamp", "seconds_from_start", "duration"):
            value = item.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                meta[key] = value
        if isinstance(item.get("inference_id"), str):
            meta["inference_id"] = item["inference_id"]
        turns.append(TranscriptTurn(role, content, "tavus", "provider", provider_meta=meta))
    return turns
