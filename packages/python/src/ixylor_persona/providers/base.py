"""Provider adapter contract."""

from __future__ import annotations

from typing import Literal, Protocol

from ..config import Persona, ProviderName
from ..models import Session, TranscriptTurn


class AmbiguousStartError(Exception):
    """A provider start failed after the provider may already have created a billable session.

    ``provider_session_id`` is set when the provider returned an id before the rest of its
    answer proved unusable; otherwise the caller must look the session up by its marks.
    """

    code = "ambiguous_start"

    def __init__(self, message: str, provider_session_id: str | None = None) -> None:
        """Record the failure and any provider id that is already known."""
        super().__init__(message)
        self.provider_session_id = provider_session_id


class StopUnconfirmedError(Exception):
    """The provider neither confirmed nor ruled out that the session ended (e.g. Anam 404).

    The caller keeps cleanup responsibility: the attempt stays unconfirmed, counted against
    the budget, and is retried until confirmed or past the provider-side caps.
    """

    code = "stop_unconfirmed"


class ProviderAdapter(Protocol):
    """Server-side provider operations."""

    @property
    def name(self) -> ProviderName: ...

    async def start(self, session: Session, persona: Persona) -> dict[str, str]: ...
    async def stop(self, provider_session_id: str) -> None:
        """Return only once the provider confirmed the session is ended; otherwise raise
        (:class:`StopUnconfirmedError` when the answer is inconclusive)."""
        ...

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        """True only if the provider confirms this session carries our marks for ``session_id``."""
        ...

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        """Attempt key from the marker of a provider session proven ours for ``session_id``.

        ``None`` when the session is not ours or its marker names no attempt. Raises when the
        provider cannot answer, so the caller can retry.
        """
        ...

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None: ...
    async def list_active(self) -> list[dict[str, object]]:
        """Owned open sessions: ``provider_session_id``, ``session_id``, ``attempt_key``
        (``None`` if the marker has none) and ``created_at`` (``None`` if unknown)."""
        ...

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]: ...
