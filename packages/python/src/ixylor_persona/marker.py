"""Provider session markers and input sanitization."""

import re

_MARKER = re.compile(r"\[\[psdk:(ps_[a-f0-9]{26})\]\]")
_PERCEPTION = re.compile(r"<((?:user_[\w-]+)|camera_timeline)>.*?</\1>", re.DOTALL)


def make_marker(session_id: str) -> str:
    """Create a provider context marker."""
    if not re.fullmatch(r"ps_[a-f0-9]{26}", session_id):
        raise ValueError("invalid session_id")
    return f"[[psdk:{session_id}]]"


def find_marker(content: str) -> str | None:
    """Find an SDK session id in text."""
    match = _MARKER.search(content)
    return match.group(1) if match else None


def strip_marker(content: str) -> str:
    """Remove marker and provider placeholder from text."""
    return (
        _MARKER.sub("", content)
        .replace("You are a voice avatar. Replies are generated externally.", "")
        .strip()
    )


def strip_perception(content: str) -> str:
    """Remove Tavus perception blocks from a user turn."""
    return _PERCEPTION.sub("", content).strip()


def placeholder(session_id: str) -> str:
    """Create the minimal provider prompt."""
    return f"You are a voice avatar. Replies are generated externally. {make_marker(session_id)}"
