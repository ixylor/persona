"""In-process provider adapter for tests and browser E2E scaffolds."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Literal
from uuid import NAMESPACE_URL, uuid5

import httpx

from .config import Persona, ProviderName
from .models import Session, TranscriptTurn


class FakeProviderAdapter:
    """Record fake provider starts and stops without network access."""

    def __init__(self, name: ProviderName = "tavus", *, token_only: bool = False) -> None:
        """Use token-only Anam starts to simulate a browser that has yet to connect."""
        self.name = name
        self._token_only = token_only
        self._tokens: dict[str, tuple[str, str | None]] = {}
        self.started: dict[str, str] = {}
        self.keys: dict[str, str | None] = {}
        """Attempt key carried by each fake session's marker."""
        self.stopped: set[str] = set()
        self.created_at: dict[str, datetime] = {}

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        """Return a browser-safe fake credential, one id per provider attempt."""
        key = session.attempt_key()
        identifier = f"fake-{session.id}" + (f"-{key}" if key else "")
        if self.name == "anam" and self._token_only:
            self._tokens[identifier] = (session.id, key)
            return {"type": "anam", "session_token": identifier}
        self.started[identifier] = session.id
        self.keys[identifier] = key
        self.created_at[identifier] = datetime.now(UTC)
        if self.name == "anam":
            return {"type": "anam", "session_token": identifier, "conversation_id": identifier}
        return {
            "type": "tavus",
            "conversation_id": identifier,
            "room_url": f"https://daily.invalid/{identifier}",
            "meeting_token": "fake-token",
        }

    def open_anam_session(self, token: str) -> str:
        """Simulate opening a billable conversation with a token-only Anam grant."""
        sid, key = self._tokens.pop(token)
        identifier = str(uuid5(NAMESPACE_URL, token))
        self.started[identifier] = sid
        self.keys[identifier] = key
        self.created_at[identifier] = datetime.now(UTC)
        return identifier

    async def stop(self, provider_session_id: str) -> None:
        """Mark a fake session stopped, repeatedly if necessary."""
        self.stopped.add(provider_session_id)

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        """Report ownership only for sessions this fake started for ``session_id``."""
        return self.started.get(provider_session_id) == session_id

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        """Return the attempt key of a fake session started for ``session_id``."""
        if self.started.get(provider_session_id) != session_id:
            return None
        return self.keys.get(provider_session_id)

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None:
        """Return no provider transcript."""
        return None

    async def list_active(self) -> list[dict[str, object]]:
        """Return open fake sessions in the owned-session shape real adapters use."""
        return [
            {
                "provider_session_id": identifier,
                "session_id": session_id,
                "attempt_key": self.keys.get(identifier),
                "created_at": self.created_at.get(identifier),
            }
            for identifier, session_id in self.started.items()
            if identifier not in self.stopped
        ]

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]:
        """Use the common provider failure categories."""
        if isinstance(exc, (httpx.TimeoutException, httpx.NetworkError)):
            return "failover"
        if isinstance(exc, httpx.HTTPStatusError):
            status = exc.response.status_code
            if status == 429 or status >= 500:
                return "failover"
            if 400 <= status < 500:
                return "config"
        return "fatal"
