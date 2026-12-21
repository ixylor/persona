"""Errors safe to return from a customer's session endpoint."""

from __future__ import annotations

from .config import ProviderName


class SessionStartError(Exception):
    """A typed session startup failure with an HTTP-safe response body."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        provider: ProviderName | None = None,
        field: str | None = None,
        http_status: int = 422,
        details: list[dict[str, str]] | None = None,
    ) -> None:
        """Store a stable code, safe message, and suggested HTTP status."""
        super().__init__(message)
        self.code = code
        self.provider = provider
        self.field = field
        self.http_status = http_status
        self.details = details

    def to_dict(self) -> dict[str, object]:
        """Return the browser-readable error body, without user or provider payloads."""
        body: dict[str, object] = {"error": self.code[:64], "message": str(self)[:256]}
        if self.provider is not None:
            body["provider"] = self.provider
        if self.field is not None:
            body["field"] = self.field[:128]
        if self.details is not None:
            body["details"] = [
                {key[:32]: value[:128] for key, value in list(item.items())[:4]}
                for item in self.details[:5]
            ]
        return body


class PersonaConfigError(SessionStartError):
    """Persona fields are invalid or incompatible with the server configuration."""

    def __init__(self, field: str, message: str, provider: ProviderName | None = None) -> None:
        """Identify the invalid field using a safe message and a 422 status."""
        super().__init__("invalid_persona", message, field=field, provider=provider)


class _DeadlineReachedError(SessionStartError):
    def __init__(self) -> None:
        super().__init__("deadline_reached", "The session deadline is too close.", http_status=409)


def _unauthorized(provider: ProviderName) -> SessionStartError:
    return SessionStartError(
        f"{provider}_unauthorized",
        f"{provider.capitalize()} rejected the configured API key.",
        provider=provider,
        field=f"{provider.upper()}_API_KEY",
    )


def _definite_rejection(
    provider: ProviderName, status: int, resource: str, field: str
) -> SessionStartError | None:
    """Typed configuration error for a definite provider rejection, else ``None``.

    401/403 mean the API key is invalid or lacks access; 404 a missing resource; other 4xx
    (except 408 and 429) an invalid resource or request. Timeouts, 408, 429 and 5xx are
    availability failures and return ``None``.
    """
    if status in (401, 403):
        return _unauthorized(provider)
    if status == 404:
        return SessionStartError(
            f"{provider}_{resource}_not_found",
            f"The configured {resource} was not found.",
            provider=provider,
            field=field,
        )
    if 400 <= status < 500 and status not in (408, 429):
        return SessionStartError(
            f"{provider}_{resource}_invalid",
            f"{provider.capitalize()} rejected the configured {resource}.",
            provider=provider,
            field=field,
        )
    return None
