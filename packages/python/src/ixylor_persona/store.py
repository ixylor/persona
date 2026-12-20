"""Async session storage."""

from __future__ import annotations

import asyncio
from datetime import timedelta
from typing import Protocol

from .models import Session, TranscriptTurn, utcnow


class SessionStore(Protocol):
    """Storage contract for SDK sessions."""

    async def create(self, session: Session) -> None: ...
    async def get(self, session_id: str) -> Session | None: ...
    async def update(self, session: Session) -> None:
        """Save session state. Must not overwrite ``history``, which only ``append_turn`` changes."""
        ...

    async def append_turn(self, session_id: str, turn: TranscriptTurn) -> None: ...
    async def find_by_provider_session(self, provider_session_id: str) -> Session | None: ...
    async def list_active(self) -> list[Session]:
        """Return sessions that may still cost money: not ended, or ``needs_cleanup``."""
        ...


class InMemoryStore:
    """Process-local store with lazy TTL cleanup and up to 500 turns per session.

    Single process, single worker only: each worker would have its own sessions, budget and
    watchdog. A custom store adds persistence, not multi-worker support: the budget lock,
    brain runs and push-to-talk commits stay process-local, so run exactly one worker.
    """

    def __init__(self, ttl_seconds: int = 86400) -> None:
        self._sessions: dict[str, Session] = {}
        self._ttl = timedelta(seconds=ttl_seconds)
        self._lock = asyncio.Lock()

    async def create(self, session: Session) -> None:
        """Insert a session."""
        async with self._lock:
            self._sessions[session.id] = session

    async def get(self, session_id: str) -> Session | None:
        """Get a session, removing expired records."""
        async with self._lock:
            self._cleanup()
            return self._sessions.get(session_id)

    async def update(self, session: Session) -> None:
        """Replace a session record, keeping the stored history.

        History is owned by :meth:`append_turn`, so a caller holding an
        older copy can never drop turns that were appended after it read the record.
        """
        async with self._lock:
            existing = self._sessions.get(session.id)
            if existing is not None and existing is not session:
                session.history = existing.history
            self._sessions[session.id] = session

    async def append_turn(self, session_id: str, turn: TranscriptTurn) -> None:
        """Append one conversation turn, keeping the latest 500."""
        async with self._lock:
            history = self._sessions[session_id].history
            history.append(turn)
            del history[:-500]

    async def find_by_provider_session(self, provider_session_id: str) -> Session | None:
        """Find a session by provider conversation id."""
        async with self._lock:
            self._cleanup()
            return next(
                (
                    s
                    for s in self._sessions.values()
                    if any(a.provider_session_id == provider_session_id for a in s.attempts)
                ),
                None,
            )

    async def list_active(self) -> list[Session]:
        """Return sessions that may still cost money (not ended, or awaiting a confirmed stop)."""
        async with self._lock:
            self._cleanup()
            return [
                session
                for session in self._sessions.values()
                if session.status != "ended" or session.needs_cleanup
            ]

    def _cleanup(self) -> None:
        cutoff = utcnow() - self._ttl
        for key, session in list(self._sessions.items()):
            if session.created_at < cutoff and not session.needs_cleanup:
                del self._sessions[key]
