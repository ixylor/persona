"""Decide whether a provider session belongs to this SDK.

Provider accounts are often shared with other apps, so cleanup code must never
stop a session it cannot prove it created. A session counts as ours only when
two independent marks agree; anything missing or malformed means "not ours".
"""

from __future__ import annotations

import re
from datetime import datetime

from .marker import find_marker_parts, make_marker

CLIENT_LABEL = "ixylor-persona"
"""Anam ``clientLabel`` stamped on every session token this SDK mints."""

_SESSION_ID = re.compile(r"ps_[a-f0-9]{26}")


def _hosted_anam_label(session_id: str, attempt_key: str | None) -> str:
    # The token's clientLabel is echoed in the provider session record. Hosted prompts
    # belong to the customer, and a saved persona may not accept a prompt override.
    return f"{CLIENT_LABEL} {make_marker(session_id, attempt_key)}"


def _hosted_anam_mark(label: object) -> tuple[str, str] | None:
    # A hosted label is ours only when it is exactly the namespace plus a session marker that
    # names one attempt. A label without an attempt key proves nothing about this SDK.
    if not isinstance(label, str):
        return None
    parts = find_marker_parts(label)
    if parts is None:
        return None
    session_id, attempt_key = parts
    if attempt_key is None or label != _hosted_anam_label(session_id, attempt_key):
        return None
    return session_id, attempt_key


def parse_time(value: object) -> datetime | None:
    """Parse a provider ISO-8601 timestamp; ``None`` when absent or malformed."""
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


def owned_tavus(entry: dict[str, object]) -> str | None:
    """Return our session id if a Tavus conversation is ours, else ``None``."""
    mark = owned_tavus_mark(entry)
    return mark[0] if mark else None


def owned_tavus_mark(entry: dict[str, object]) -> tuple[str, str | None] | None:
    """Return ``(session_id, attempt_key)`` if a Tavus conversation is ours, else ``None``.

    Both marks must hold: ``conversation_name`` is a full SDK session id (Tavus may store the
    underscore as a space), and the ``conversational_context`` carries the marker for that id.
    ``attempt_key`` names the provider attempt; it is ``None`` for markers without one.
    """
    name = entry.get("conversation_name")
    context = entry.get("conversational_context")
    if isinstance(name, str):
        # Live finding: Tavus stores "ps_<hex>" as "ps <hex>".
        name = name.replace(" ", "_")
    if not isinstance(name, str) or not _SESSION_ID.fullmatch(name):
        return None
    parts = find_marker_parts(context) if isinstance(context, str) else None
    if parts is None or parts[0] != name:
        return None
    return parts


def owned_anam(entry: dict[str, object]) -> str | None:
    """Return our session id if an Anam session is ours, else ``None``."""
    mark = owned_anam_mark(entry)
    return mark[0] if mark else None


def owned_anam_mark(entry: dict[str, object]) -> tuple[str, str | None] | None:
    """Return ``(session_id, attempt_key)`` if an Anam session is ours, else ``None``.

    SDK-brain tokens use ``clientLabel`` and a marker in ``personaConfig.systemPrompt``.
    Hosted tokens carry the namespace and attempt marker in the provider-recorded label.
    """
    label = entry.get("clientLabel")
    if label != CLIENT_LABEL:
        return _hosted_anam_mark(label)
    config = entry.get("personaConfig")
    prompt = config.get("systemPrompt") if isinstance(config, dict) else None
    if not isinstance(prompt, str):
        return None
    return find_marker_parts(prompt)
