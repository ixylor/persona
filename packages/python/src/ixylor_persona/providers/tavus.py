"""Tavus PAL and conversation REST adapter."""

from __future__ import annotations

import os
from collections.abc import Mapping
from typing import Literal
from urllib.parse import quote

import httpx

from .._ownership import owned_tavus, owned_tavus_mark, parse_time
from ..config import Persona
from ..marker import placeholder
from ..models import Session, TranscriptTurn
from .base import AmbiguousStartError, _write_resource

_PALS_URL = "https://tavusapi.com/v2/pals"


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
    ) -> None:
        self._key = api_key
        self._brain_secret = brain_secret
        self._callback_secret = callback_secret
        self._base = public_base_url.rstrip(":/") + prefix
        self._owns_client = client is None
        self._client = client or httpx.AsyncClient(base_url="https://tavusapi.com/v2", timeout=10)
        self._dev_mode = dev_mode
        self._env: Mapping[str, str] = os.environ if env is None else env

    async def aclose(self) -> None:
        """Close the HTTP client if this adapter created it; a caller-owned client is kept."""
        if self._owns_client:
            await self._client.aclose()

    @property
    def _headers(self) -> dict[str, str]:
        return {"x-api-key": self._key}

    def pal_body(self, persona: Persona) -> dict[str, object]:
        """Build the full-mode PAL with external LLM."""
        cfg = persona.providers.tavus
        if cfg is None:
            raise ValueError("providers.tavus missing")
        tts: dict[str, str] = {
            "tts_engine": cfg.tts.engine,
            "external_voice_id": cfg.tts.external_voice_id,
        }
        if cfg.tts.model:
            tts["tts_model_name"] = cfg.tts.model
        if cfg.tts.api_key_env:
            # A private voice: the vendor key comes from the server environment only.
            key = self._env.get(cfg.tts.api_key_env, "")
            if not key.strip():
                raise ValueError(f"{cfg.tts.api_key_env} is not set (providers.tavus.tts)")
            tts["api_key"] = key
        return {
            "pal_name": persona.name,
            "pipeline_mode": "full",
            "system_prompt": "You are a voice avatar. Replies are generated externally.",
            "default_face_id": cfg.face_id,
            "layers": {
                "llm": {
                    "model": "ixylor-persona-brain",
                    "base_url": self._base + "/brain/v1",
                    "api_key": self._brain_secret,
                    "speculative_inference": False,
                },
                "tts": tts,
                "perception": {"perception_model": cfg.perception},
                "conversational_flow": {"turn_taking_patience": cfg.turn_taking_patience},
            },
        }

    async def create_pal(self, persona: Persona) -> str:
        """Register a PAL and return its id."""
        response = await _write_resource(
            self._client, "POST", _PALS_URL, self.pal_body(persona), self._headers
        )
        return str(response.json()["pal_id"])

    async def update_pal(self, pal_id: str, persona: Persona) -> bool:
        """Update the PAL in place and return False if it no longer exists."""
        response = await _write_resource(
            self._client,
            "PATCH",
            f"{_PALS_URL}/{quote(pal_id, safe='')}",
            _pal_patch(self.pal_body(persona)),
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
        body: dict[str, object] = {
            "pal_id": pal_id,
            "face_id": cfg.face_id,
            "conversation_name": session.id,
            "conversational_context": placeholder(session.id, session.attempt_key()),
            "callback_url": self._base + "/webhooks/tavus",
            "callback_secret": self._callback_secret,
            "require_auth": True,
            # Private room: one human plus the face; nobody else can join with the link.
            "max_participants": 2,
            "properties": {
                "max_call_duration": persona.max_session_seconds,
                "participant_left_timeout": 0,
                "participant_absent_timeout": 60,
            },
        }
        if persona.greeting:
            body["custom_greeting"] = persona.greeting
        if self._dev_mode:
            body["test_mode"] = True
        return body

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        """Create a browser-joinable conversation."""
        cfg = persona.providers.tavus
        if cfg is None or not cfg.pal_id:
            raise ValueError("providers.tavus.pal_id missing; run ixylor-persona setup")
        try:
            response = await self._client.post(
                "https://tavusapi.com/v2/conversations",
                json=self.conversation_body(session, persona, cfg.pal_id),
                headers=self._headers,
            )
        except (httpx.ConnectError, httpx.ConnectTimeout):
            raise  # the request never reached Tavus, so nothing was created
        except (httpx.TimeoutException, httpx.ReadError, httpx.RemoteProtocolError) as exc:
            raise AmbiguousStartError("Tavus create outcome unknown") from exc
        response.raise_for_status()
        try:
            data = response.json()
        except ValueError as exc:
            raise AmbiguousStartError("Tavus create returned invalid JSON") from exc
        conversation_id = data.get("conversation_id") if isinstance(data, dict) else None
        if not isinstance(conversation_id, str) or not conversation_id:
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
        if response.status_code == 404 or (
            response.status_code == 400 and "ended" in response.text.lower()
        ):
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
        if isinstance(exc, (httpx.TimeoutException, httpx.NetworkError, AmbiguousStartError)):
            return "failover"
        if isinstance(exc, httpx.HTTPStatusError):
            status = exc.response.status_code
            if (
                status == 429
                or status >= 500
                or (status == 400 and "maximum concurrent" in exc.response.text.lower())
            ):
                return "failover"
            if status in (400, 401, 403, 422):
                return "config"
        return "fatal"

    async def list_active(self, *, max_pages: int = 50) -> list[dict[str, object]]:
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
            entries = data.get("data", data.get("conversations", []))
            if not isinstance(entries, list):
                raise TypeError("invalid Tavus conversation list")
            seen += len(entries)
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                mark = owned_tavus_mark(entry)
                identifier = entry.get("conversation_id")
                if mark and isinstance(identifier, str) and entry.get("status") != "ended":
                    owned.append(
                        {
                            "provider_session_id": identifier,
                            "session_id": mark[0],
                            "attempt_key": mark[1],
                            "created_at": parse_time(entry.get("created_at")),
                        }
                    )
            total = data.get("total_count")
            if not entries or not isinstance(total, int) or seen >= total:
                return owned
        return owned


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
        if role not in ("user", "assistant"):
            continue
        meta: dict[str, object] = {}
        for key in ("timestamp", "seconds_from_start", "duration"):
            value = item.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                meta[key] = value
        if isinstance(item.get("inference_id"), str):
            meta["inference_id"] = item["inference_id"]
        turns.append(
            TranscriptTurn(
                role, str(item.get("content", "")), "tavus", "provider", provider_meta=meta
            )
        )
    return turns
