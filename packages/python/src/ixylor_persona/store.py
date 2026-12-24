"""Async session storage."""

from __future__ import annotations

import asyncio
import sqlite3
from collections import OrderedDict
from collections.abc import Callable
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
from typing import Protocol, runtime_checkable

from .models import Session, TranscriptTurn, utcnow

_MAX_RUNTIME_PALS = 128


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


@runtime_checkable
class _TavusPalStore(Protocol):  # noqa: PYI046 - checked by PersonaServer
    async def load_tavus_pals(self) -> dict[str, str]: ...
    async def save_tavus_pal(self, digest: str, pal_id: str) -> None:
        """Mark the PAL as most recently used and evict older entries beyond the limit."""
        ...


class InMemoryStore:
    """Process-local store with lazy TTL cleanup and up to 500 turns per session.

    Single process, single worker only: each worker would have its own sessions, budget and
    watchdog. A custom store adds persistence, not multi-worker support: the budget lock,
    brain runs and push-to-talk commits stay process-local, so run exactly one worker.
    """

    def __init__(
        self,
        ttl_seconds: int = 86400,
        *,
        tavus_pal_cache_path: str | Path | None = None,
        clock: Callable[[], datetime] = utcnow,
    ) -> None:
        """Keep sessions in memory, with optional SQLite persistence for Tavus PAL ids.

        ``clock`` measures session age for TTL cleanup; ``PersonaServer`` passes its own clock.
        """
        self._clock = clock
        self._sessions: dict[str, Session] = {}
        self._ttl = timedelta(seconds=ttl_seconds)
        self._lock = asyncio.Lock()
        self._pal_cache_path = tavus_pal_cache_path
        self._pals: OrderedDict[str, str] = OrderedDict()

    def _pal_cache(self, path: str | Path, entry: tuple[str, str] | None) -> dict[str, str]:
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS tavus_pals (digest TEXT PRIMARY KEY, id TEXT)")
            if entry is not None:
                # Replacing a row gives it a new rowid, preserving recency with the old schema.
                db.execute("INSERT OR REPLACE INTO tavus_pals VALUES (?, ?)", entry)
                db.execute(
                    "DELETE FROM tavus_pals WHERE rowid IN ("
                    "SELECT rowid FROM tavus_pals ORDER BY rowid DESC LIMIT -1 OFFSET ?)",
                    (_MAX_RUNTIME_PALS,),
                )
                return {}
            return dict(db.execute("SELECT digest, id FROM tavus_pals"))

    async def load_tavus_pals(self) -> dict[str, str]:
        """Read the content hashes and IDs of cached runtime Tavus PALs."""
        if self._pal_cache_path is not None:
            return await asyncio.to_thread(self._pal_cache, self._pal_cache_path, None)
        return dict(self._pals)

    async def save_tavus_pal(self, digest: str, pal_id: str) -> None:
        """Record a runtime PAL use and retain the most recent 128 entries."""
        if self._pal_cache_path is not None:
            await asyncio.to_thread(self._pal_cache, self._pal_cache_path, (digest, pal_id))
        else:
            self._pals[digest] = pal_id
            self._pals.move_to_end(digest)
            if len(self._pals) > _MAX_RUNTIME_PALS:
                self._pals.popitem(last=False)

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
        """Append a turn, retaining 500 brain turns and 500 reconciliation turns."""
        async with self._lock:
            history = self._sessions[session_id].history
            history.append(turn)
            trusted = turn.source == "brain"
            matching = [
                index for index, item in enumerate(history) if (item.source == "brain") == trusted
            ]
            if len(matching) > 500:
                del history[matching[0]]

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
        cutoff = self._clock() - self._ttl
        for key, session in list(self._sessions.items()):
            if (
                session.status == "ended"
                and not session.needs_cleanup
                and session.created_at < cutoff
            ):
                del self._sessions[key]
