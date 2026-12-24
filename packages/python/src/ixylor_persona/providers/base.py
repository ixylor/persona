"""Provider adapter contract."""

from __future__ import annotations

from typing import Literal, Protocol
from urllib.parse import quote

import httpx

from ..config import Persona, ProviderName
from ..models import Session, TranscriptTurn


async def _read_resource(
    client: httpx.AsyncClient,
    url: str,
    identifier: str,
    headers: dict[str, str],
) -> httpx.Response:
    # HTTP clients normalize dot segments, even though they are opaque IDs to this SDK.
    segment = (
        quote(identifier, safe="")
        if identifier not in (".", "..")
        else identifier.replace(".", "%2E")
    )
    return await client.get(f"{url}/{segment}", headers=headers, follow_redirects=False)


async def _write_resource(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    body: dict[str, object] | list[dict[str, object]],
    headers: dict[str, str],
    *,
    allow_missing: bool = False,
) -> httpx.Response:
    """Write a setup resource and keep provider-provided details out of errors."""
    try:
        request = client.build_request(method, url, json=body, headers=headers)
    except UnicodeEncodeError:
        raise httpx.LocalProtocolError(f"{method} provider resource has invalid headers") from None
    try:
        response = await client.send(request, follow_redirects=False)
    except httpx.RequestError as exc:
        raise type(exc)(f"{method} provider resource failed", request=request) from None
    if not response.is_success and not (allow_missing and response.status_code == 404):
        raise httpx.HTTPStatusError(
            f"{method} provider resource failed with HTTP {response.status_code}",
            request=request,
            response=response,
        )
    return response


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


class _IncompleteListingError(ValueError):
    """The listing was incomplete, but the returned entries can still be reconciled."""

    def __init__(self, provider: str, items: list[dict[str, object]]) -> None:
        super().__init__(f"Incomplete {provider} listing")
        self.items = items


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
