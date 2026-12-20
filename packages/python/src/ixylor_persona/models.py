"""Session and brain data models."""

from __future__ import annotations

import asyncio
import secrets
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Literal

from .config import Persona, ProviderName


def utcnow() -> datetime:
    """Return a timezone-aware timestamp."""
    return datetime.now(UTC)


def new_attempt_key() -> str:
    """Return a random 12-hex attempt key; it marks one provider attempt (SPEC §5.3)."""
    return secrets.token_hex(6)


@dataclass
class TranscriptTurn:
    """A final conversation turn."""

    role: Literal["user", "assistant"]
    text: str
    provider: ProviderName
    source: Literal["brain", "client", "provider"]
    interrupted: bool = False
    ts: datetime = field(default_factory=utcnow)
    provider_meta: dict[str, object] | None = None
    """Provider reconciliation data (``source == "provider"`` only), as the provider reported
    it: Anam ``timestamp``, ``speaking_duration_seconds``, ``was_interrupted``; Tavus
    ``timestamp``, ``seconds_from_start``, ``duration``, ``inference_id``. Never part of
    the brain history."""


@dataclass
class Attempt:
    """One provider attempt in a session."""

    provider: ProviderName
    provider_session_id: str | None = None
    started_at: datetime = field(default_factory=utcnow)
    ended_at: datetime | None = None
    """Set only once the provider confirmed the stop (or the session can no longer exist)."""
    end_reason: str | None = None
    stop_state: Literal["none", "pending", "confirmed", "failed", "abandoned"] = "none"
    """``pending``/``failed`` stops are retried by the sweeper and still count against the budget."""
    key: str = field(default_factory=new_attempt_key)
    """Random id in this attempt's provider marker: a provider session proven to carry it belongs
    to exactly this attempt, never to a sibling attempt of the same session."""
    created: bool = False
    """True once the provider answered the start successfully (credentials returned)."""


InputMode = Literal["hands_free", "push_to_talk"]


@dataclass
class PendingCommit:
    """A push-to-talk turn the browser committed: the hash of its text, usable once."""

    turn_id: str
    text_sha256: str
    expires_at: datetime
    received_at: datetime | None = None
    """When the server recorded the commit (for ``commit_to_brain_ms``)."""


@dataclass
class Session:
    """SDK-owned conversation state."""

    id: str
    persona: Persona
    provider: ProviderName
    metadata: dict[str, object] = field(default_factory=dict)
    status: Literal["starting", "active", "ended"] = "active"
    attempts: list[Attempt] = field(default_factory=list)
    history: list[TranscriptTurn] = field(default_factory=list)
    created_at: datetime = field(default_factory=utcnow)
    last_heartbeat_at: datetime = field(default_factory=utcnow)
    grants: dict[str, SessionGrant] = field(default_factory=dict)
    deadline_at: datetime | None = None
    """Absolute end of the whole session, fixed at create and unchanged across failover."""
    needs_cleanup: bool = False
    """True while any provider attempt may still be running (stop not confirmed)."""
    client_token_hash: str | None = None
    """SHA-256 hex digest of the per-session browser capability token. The token itself is
    never stored; a session without a hash accepts no browser calls."""
    input_mode: InputMode = "hands_free"
    """Current input mode; starts from persona ``input.mode`` and is changed by ``/turn``."""
    ptt_commits: list[PendingCommit] = field(default_factory=list)
    """Unexpired push-to-talk commits, oldest first, at most 8; each admits one brain call."""

    auth: dict[str, object] | None = field(default=None, repr=False)
    manual_switches: int = 0
    """Manual switch requests admitted after validation, including failed provider starts."""

    def attempt_key(self) -> str | None:
        """Key of the newest attempt (the one being started), for its provider marker."""
        return self.attempts[-1].key if self.attempts else None


@dataclass
class SessionGrant:
    """Browser-safe credentials and connection settings."""

    session_id: str
    persona: str
    provider: ProviderName
    attempt: int
    remaining: list[ProviderName]
    credentials: dict[str, str]
    client_config: dict[str, object]
    max_session_seconds: int = 0
    """Seconds left before ``deadline_at``; the provider session is capped to this."""
    deadline_at: str = ""
    """ISO-8601 UTC absolute session deadline."""


@dataclass(frozen=True)
class PerceptionItem:
    """One Tavus perception block from the current turn."""

    kind: str
    content: str


@dataclass
class BrainContext:
    """Input to the application brain callback."""

    persona: Persona
    session_id: str
    messages: list[dict[str, str]]
    metadata: dict[str, object]
    provider: ProviderName
    cancelled: asyncio.Event = field(default_factory=asyncio.Event)
    generation_id: str = ""
    attempt: int = 0
    first_token_deadline: float | None = None
    auth: Mapping[str, object] | None = field(default=None, repr=False)
    perception: tuple[PerceptionItem, ...] | None = field(default=None, repr=False)
    brain_order: tuple[str, ...] | None = None
    brain_exhausted_line: str | None = None

    def remaining_first_token_seconds(self) -> float | None:
        """Seconds left on the event loop clock, or None without a deadline."""
        if self.first_token_deadline is None:
            return None
        return max(0.0, self.first_token_deadline - asyncio.get_running_loop().time())


BrainChunk = str
SessionEvent = Literal["started", "failover", "ended", "error", "orphan_ended"]
