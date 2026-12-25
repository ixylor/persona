"""Session and brain data models."""

from __future__ import annotations

import asyncio
import secrets
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Literal, Self

from pydantic import BaseModel, Field, SkipValidation, field_serializer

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
    said_by: Literal["server", "browser", "provider"] | None = None
    """Set when the application had the avatar say these words: through ``PersonaServer.say``, or
    in the browser, whose claim is untrusted (``source`` is then ``client``). ``provider`` marks
    Anam's notice that the user is silent, which stands in the user's place but was never said."""
    _delivery_id: str | None = field(default=None, repr=False, compare=False)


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
    attempt_key: str | None = None


@dataclass
class PendingLine:
    """Words from ``PersonaServer.say`` that the browser has not reported as spoken yet."""

    id: str
    text: str
    while_idle: bool = False
    """Asked for while the call was idle: pointless once the person is back."""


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
    grants: dict[str, _AttemptGrant] = field(default_factory=dict)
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

    lines: list[PendingLine] = field(default_factory=list)
    """What the application wants the avatar to say next, oldest first."""
    idle_at: datetime | None = None
    """When the present silence was reported as idle; ``None`` while the call is not idle."""
    idle_quiet_seconds: float = 0
    """How long the call had been quiet at ``idle_at``."""

    auth: dict[str, object] | None = field(default=None, repr=False)
    manual_switches: int = 0
    """Manual switch requests admitted after validation, including failed provider starts."""
    _failover_request: tuple[int, str, str, str | None] | None = field(default=None, repr=False)
    _granted_attempt: int = field(default=0, repr=False)

    can_rejoin: bool = False
    reconnect_until: datetime | None = None
    network_back: bool = False
    rejoins: int = 0
    live_since: datetime | None = None
    live_reported: bool = False
    live_seconds: float = 0
    ending_soon_reported: bool = False
    end_reason: str | None = None

    def attempt_key(self) -> str | None:
        """Key of the newest attempt (the one being started), for its provider marker."""
        return self.attempts[-1].key if self.attempts else None


@dataclass(frozen=True)
class RunningSession:
    """Read-only summary of a session that may still cost money.

    Holds no token, key, prompt, metadata, transcript or provider session id.
    """

    session_id: str
    user_id: str | None
    """``user_id`` given to ``create_session`` or returned by ``authorize``, when a string."""
    persona: str
    """Persona name."""
    provider: ProviderName
    """Provider of the newest attempt."""
    status: Literal["starting", "active", "ended"]
    """``ended`` sessions are listed only while a provider stop is unconfirmed."""
    started_at: datetime
    deadline_at: datetime | None
    """When the server ends the session at the latest; ``None`` until pre-flight has passed."""
    stop_pending: bool
    """True while the server is still trying to confirm the stop of a provider attempt."""


class _AnamCredentials(BaseModel):
    type: Literal["anam"]
    session_token: str = Field(min_length=1)


class _TavusCredentials(BaseModel):
    type: Literal["tavus"]
    conversation_id: str = Field(min_length=1)
    room_url: str = Field(min_length=1)
    meeting_token: str = Field(min_length=1)


class _ClientConfig(BaseModel):
    start_timeout_ms: int
    media_stall_ms: int
    input_mode: Literal["hands_free", "push_to_talk"]
    camera_to_provider: bool = Field(
        description='Older-client form of camera: true unless camera is "off".'
    )
    camera: Literal["off", "optional", "required"] = Field(
        default="off",
        description=(
            'Effective camera requirement of the session. "optional": send video only to '
            'camera-capable attempts; "required": the session needs the camera; "off" also when '
            "no provider in the session order accepts the camera. Missing means derive it from "
            "camera_to_provider."
        ),
    )
    brain_mode: Literal["sdk", "provider"] = Field(
        default="sdk",
        description=(
            'Who generates replies for this attempt. "sdk": the server brain, which enforces the '
            'push-to-talk commit gate; "provider": the provider-hosted LLM. Missing means "sdk".'
        ),
    )

    ptt: dict[str, object] = Field(
        description=(
            "Provider push-to-talk tuning. 'anam': {push_to_talk, hands_free}, each a camelCase "
            "Anam voiceDetectionOptions object (endOfSpeechSensitivity?, "
            "silenceBeforeAutoEndTurnSeconds, silenceBeforeSkipTurnSeconds) to send via the "
            "persona_config data message when that mode becomes effective. 'tavus': "
            "{participant_pause_sensitivity}. Unknown or missing entries mean no tuning."
        )
    )
    greeting: bool = Field(
        default=False,
        description=(
            "True only when this attempt speaks the persona greeting (no earlier attempt of the "
            "session was created). Missing means false."
        ),
    )


class _AttemptGrant(BaseModel):
    """An attempt grant cached internally without the browser capability."""

    session_id: str = Field(pattern=r"^ps_[a-f0-9]{26}$")
    persona: str
    # These names come from the server's resolved registry, never a provider response.
    provider: SkipValidation[ProviderName]
    attempt: int
    remaining: list[SkipValidation[ProviderName]]
    credentials: _AnamCredentials | _TavusCredentials = Field(repr=False)
    client_config: _ClientConfig
    max_session_seconds: int = Field(ge=0)
    deadline_at: datetime

    @field_serializer("deadline_at", when_used="json")
    def _deadline_json(self, deadline: datetime) -> str:
        return deadline.isoformat()


class SessionGrant(_AttemptGrant):
    """Browser-safe credentials and connection settings for one validated attempt."""

    client_token: str = Field(
        repr=False,
        min_length=32,
        description=(
            "Per-session capability token. Send as 'Authorization: Bearer <token>' on every "
            'later session route; /end also accepts it as {"client_token": ...} in the body. '
            "Unchanged across failover."
        ),
    )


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


class SessionEvent(str):
    """Name of a lifecycle event, as a plain string with details about it.

    Compare it with the event name, for example ``event == "ended"``.
    """

    reason: str | None
    """``ended``: why, for example ``idle_timeout``, ``deadline`` or ``heartbeat_lost``.
    ``failover``: what the browser reported, ``network`` for a rejoin."""
    ends_in_seconds: float | None
    """``idle``, ``network_lost`` and ``ending_soon``: time left, ``None`` when the call goes on."""
    provider: ProviderName | None
    """``live`` and ``failover``: the provider now on the call."""
    from_provider: ProviderName | None
    """``failover``: the provider before."""
    seconds: float | None
    """``ended``: how long the avatar was on screen."""
    providers: tuple[ProviderName, ...] | None
    """``ended``: every provider that was used, in order."""

    def __new__(
        cls,
        name: str,
        *,
        reason: str | None = None,
        ends_in_seconds: float | None = None,
        provider: ProviderName | None = None,
        from_provider: ProviderName | None = None,
        seconds: float | None = None,
        providers: tuple[ProviderName, ...] | None = None,
    ) -> Self:
        """Name an event; the details are optional."""
        event = super().__new__(cls, name)
        event.reason = reason
        event.ends_in_seconds = ends_in_seconds
        event.provider = provider
        event.from_provider = from_provider
        event.seconds = seconds
        event.providers = providers
        return event
