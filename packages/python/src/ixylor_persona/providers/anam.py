"""Anam REST adapter."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Literal

import httpx

from .._ownership import CLIENT_LABEL, owned_anam, owned_anam_mark, parse_time
from ..config import Persona
from ..marker import placeholder
from ..models import Session, TranscriptTurn

ANAM_TOKEN_SECONDS = 120
"""Anam session-token lifetime (Anam's minimum); an unused token cannot start a session after it."""


class AnamAdapter:
    """Mint Anam tokens and stop Anam sessions."""

    name: Literal["anam"] = "anam"

    def __init__(self, api_key: str, llm_id: str, client: httpx.AsyncClient | None = None) -> None:
        self._key = api_key
        self._llm_id = llm_id
        self._owns_client = client is None
        self._client = client or httpx.AsyncClient(base_url="https://api.anam.ai", timeout=10)

    async def aclose(self) -> None:
        """Close the HTTP client if this adapter created it; a caller-owned client is kept."""
        if self._owns_client:
            await self._client.aclose()

    def token_body(self, session: Session, persona: Persona) -> dict[str, object]:
        """Build the ephemeral token request."""
        cfg = persona.providers.anam
        if cfg is None:
            raise ValueError("providers.anam missing")
        body: dict[str, object] = {
            "name": persona.name,
            "avatarId": cfg.avatar_id,
            "voiceId": cfg.voice_id,
            "llmId": self._llm_id,
            "systemPrompt": placeholder(session.id, session.attempt_key()),
            "maxSessionLengthSeconds": persona.max_session_seconds,
            "skipGreeting": persona.greeting is None,
            # Replies come only from our brain; fillers would speak while PTT suppresses calls.
            "useFillerPhrases": False,
        }
        if persona.greeting is not None:
            body["initialMessage"] = persona.greeting
        if cfg.avatar_model:
            body["avatarModel"] = cfg.avatar_model
        names = {
            "end_of_speech_sensitivity": "endOfSpeechSensitivity",
            "silence_before_auto_end_turn_seconds": "silenceBeforeAutoEndTurnSeconds",
            "silence_before_session_end_seconds": "silenceBeforeSessionEndSeconds",
        }
        overrides = cfg.voice_detection.model_dump(exclude_none=True) if cfg.voice_detection else {}
        detection = {names[k]: v for k, v in overrides.items()}
        detection.setdefault("silenceBeforeSessionEndSeconds", 180)
        body["voiceDetectionOptions"] = detection
        return {
            "personaConfig": body,
            "clientLabel": CLIENT_LABEL,
            "maxSessions": 1,
            "expiresInSeconds": ANAM_TOKEN_SECONDS,
        }

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        """Mint a browser-safe Anam session token."""
        response = await self._client.post(
            "https://api.anam.ai/v1/auth/session-token",
            json=self.token_body(session, persona),
            headers={"Authorization": f"Bearer {self._key}"},
        )
        response.raise_for_status()
        return {"type": "anam", "session_token": str(response.json()["sessionToken"])}

    async def stop(self, provider_session_id: str) -> None:
        """Stop a billable Anam session, retrying one 502."""
        for attempt in range(2):
            response = await self._client.post(
                f"https://api.anam.ai/v1/sessions/{provider_session_id}/stop",
                headers={"Authorization": f"Bearer {self._key}"},
            )
            if response.status_code == 404:
                return
            if response.status_code == 502 and attempt == 0:
                continue
            response.raise_for_status()
            return

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        """Ask Anam whether a session carries both SDK ownership marks for ``session_id``.

        HTTP errors, including 404, raise so the caller can retry later: live testing showed
        Anam answers 404 for a session created moments ago, so 404 is not proof it is foreign.
        Nothing is ever bound without positive proof, so retrying is safe.
        """
        response = await self._client.get(
            f"https://api.anam.ai/v1/sessions/{provider_session_id}",
            headers={"Authorization": f"Bearer {self._key}"},
        )
        response.raise_for_status()
        data = response.json()
        return isinstance(data, dict) and owned_anam(data) == session_id

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        """Return the attempt key Anam reports for a session proven ours for ``session_id``.

        ``None`` means not ours (or a marker without an attempt key). HTTP errors, including
        404, raise so the caller retries: Anam may not show a just-created session yet.
        """
        response = await self._client.get(
            f"https://api.anam.ai/v1/sessions/{provider_session_id}",
            headers={"Authorization": f"Bearer {self._key}"},
        )
        response.raise_for_status()
        data = response.json()
        mark = owned_anam_mark(data) if isinstance(data, dict) else None
        return mark[1] if mark is not None and mark[0] == session_id else None

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None:
        """Fetch a provider transcript when available."""
        response = await self._client.get(
            f"https://api.anam.ai/v1/sessions/{provider_session_id}/transcript",
            headers={"Authorization": f"Bearer {self._key}"},
        )
        if response.status_code == 404:
            return None
        response.raise_for_status()
        data = response.json()
        entries = data if isinstance(data, list) else data.get("messages", [])
        turns: list[TranscriptTurn] = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            role = entry.get("role")
            text = entry.get("message", entry.get("content"))
            if role in ("user", "persona", "assistant") and isinstance(text, str):
                turns.append(
                    TranscriptTurn(
                        "user" if role == "user" else "assistant",
                        text,
                        "anam",
                        "provider",
                        bool(entry.get("wasInterrupted", entry.get("interrupted", False))),
                    )
                )
        return turns

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]:
        """Classify credential creation failures."""
        if isinstance(exc, (httpx.TimeoutException, httpx.NetworkError)):
            return "failover"
        if isinstance(exc, httpx.HTTPStatusError):
            status = exc.response.status_code
            if status == 429 or status >= 500:
                return "failover"
            if status in (400, 401, 403, 422):
                return "config"
        return "fatal"

    async def account_active_count(self) -> int:
        """Read the account-wide active session count, including other apps' sessions."""
        response = await self._client.get(
            "https://api.anam.ai/v1/sessions/concurrency",
            headers={"Authorization": f"Bearer {self._key}"},
        )
        response.raise_for_status()
        data = response.json()
        active = data.get("active", 0) if isinstance(data, dict) else 0
        return active if isinstance(active, int) else 0

    async def list_active(
        self,
        *,
        now: datetime | None = None,
        lookback_seconds: int = 7200,
        max_pages: int = 20,
    ) -> list[dict[str, object]]:
        """List open Anam sessions that this SDK provably created.

        Anam lists sessions newest first and cannot filter by label, so pages are read
        until sessions are older than ``lookback_seconds`` (longer than any session cap).
        Sessions of other apps on the same account are never returned.
        """
        cutoff = (now or datetime.now(UTC)) - timedelta(seconds=lookback_seconds)
        owned: list[dict[str, object]] = []
        for page in range(1, max_pages + 1):
            response = await self._client.get(
                "https://api.anam.ai/v1/sessions",
                params={"perPage": 100, "page": page},
                headers={"Authorization": f"Bearer {self._key}"},
            )
            response.raise_for_status()
            data = response.json()
            entries = data.get("data") if isinstance(data, dict) else None
            if not isinstance(entries, list) or not entries:
                return owned
            reached_cutoff = False
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                # Live listings carry `startTime`; `createdAt` is a fallback for older shapes.
                created = parse_time(entry.get("startTime")) or parse_time(entry.get("createdAt"))
                if created is not None and created < cutoff:
                    reached_cutoff = True
                    continue
                mark = owned_anam_mark(entry)
                identifier = entry.get("id")
                if mark and isinstance(identifier, str) and entry.get("endTime") is None:
                    owned.append(
                        {
                            "provider_session_id": identifier,
                            "session_id": mark[0],
                            "attempt_key": mark[1],
                            "created_at": created,
                        }
                    )
            meta = data.get("meta")
            if reached_cutoff or not (isinstance(meta, dict) and meta.get("next")):
                return owned
        return owned
