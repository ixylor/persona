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
