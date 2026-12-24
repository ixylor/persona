"""Provider session markers and input sanitization."""

from __future__ import annotations

import re
import unicodedata
from bisect import bisect_left

_SID = r"ps_[a-f0-9]{26}"
_KEY = r"[a-f0-9]{12}"
_MARKER = re.compile(rf"\[\[psdk:({_SID})(?:\.({_KEY}))?\]\]")
_PERCEPTION_OPEN = re.compile(r"<(user_[\w-]+|camera_timeline)>")
_PERCEPTION_CLOSE = re.compile(r"</(user_[\w-]+|camera_timeline)>")
_TURN_SPACE = re.compile(
    r"[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+"
)
"""Whitespace for push-to-talk canonical text: the union of what Python and JavaScript call
whitespace, listed explicitly so both implementations split on exactly the same characters."""


def make_marker(session_id: str, attempt_key: str | None = None) -> str:
    """Create a provider context marker, optionally naming one provider attempt."""
    if not re.fullmatch(_SID, session_id):
        raise ValueError("invalid session_id")
    if attempt_key is None:
        return f"[[psdk:{session_id}]]"
    if not re.fullmatch(_KEY, attempt_key):
        raise ValueError("invalid attempt_key")
    return f"[[psdk:{session_id}.{attempt_key}]]"


def find_marker(content: str) -> str | None:
    """Find an SDK session id in text."""
    match = _MARKER.search(content)
    return match.group(1) if match else None


def find_marker_parts(content: str) -> tuple[str, str | None] | None:
    """Find an SDK marker and return ``(session_id, attempt_key or None)``."""
    match = _MARKER.search(content)
    return (match.group(1), match.group(2)) if match else None


def find_all_markers(content: str) -> list[tuple[str, str | None]]:
    """Every SDK marker in text, in order, as ``(session_id, attempt_key or None)``."""
    return [(match.group(1), match.group(2)) for match in _MARKER.finditer(content)]


def strip_marker(content: str) -> str:
    """Remove marker and provider placeholder from text."""
    return (
        _MARKER.sub("", content)
        .replace("You are a voice avatar. Replies are generated externally.", "")
        .strip()
    )


def _split_perception(content: str) -> tuple[str, list[tuple[str, str]]]:
    """Return the text outside perception blocks, and the blocks, in linear time."""
    closings: dict[str, list[int]] = {}
    for closing in _PERCEPTION_CLOSE.finditer(content):
        closings.setdefault(closing[1], []).append(closing.start())
    spoken: list[str] = []
    blocks: list[tuple[str, str]] = []
    position = searched = 0
    while (opening := _PERCEPTION_OPEN.search(content, searched)) is not None:
        name = opening[1]
        searched = opening.end()
        ends = closings.get(name, [])
        following = bisect_left(ends, searched)
        if following == len(ends):
            continue  # never closed
        end = ends[following]
        spoken.append(content[position : opening.start()])
        blocks.append((name, content[searched:end]))
        position = searched = end + len(name) + 3
    spoken.append(content[position:])
    return "".join(spoken), blocks


def _perception_blocks(content: str) -> list[tuple[str, str]]:
    return _split_perception(content)[1]


def strip_perception(content: str) -> str:
    """Remove Tavus perception blocks from a user turn."""
    return _split_perception(content)[0].strip()


def cut_perception(content: str) -> str:
    """Remove perception blocks, and everything from a block that was never closed."""
    spoken = strip_perception(content)
    opening = _PERCEPTION_OPEN.search(spoken)
    return spoken if opening is None else spoken[: opening.start()].strip()


_NOISE = re.compile(r"\*{1,2}\s*inaudible\s*\*{1,2}|[\[(]\s*inaudible\s*[\])]", re.IGNORECASE)


def strip_noise(text: str) -> str:
    """Remove the marks a provider's speech recognition leaves for sound that was not speech.

    Anam writes ``**Inaudible**`` into the text, mostly at the start of a push-to-talk turn.
    Text that holds nothing else is returned as it is.
    """
    return " ".join(_NOISE.sub(" ", text).split()) if _NOISE.search(text) else text


_SILENCE_NOTICE = re.compile(r"\*\*User has been silent for \d+ seconds?\.?\*\*")


def is_silence_notice(text: str) -> bool:
    """True for the message Anam sends in the user's place when nobody speaks for a while."""
    return _SILENCE_NOTICE.fullmatch(text.strip()) is not None


def canonical_turn_text(text: str) -> str:
    """Canonical push-to-talk text: NFC, whitespace runs collapsed to one space, trimmed.

    The browser computes the same form (``contracts/ptt-canonical.json`` holds shared fixtures).
    """
    return " ".join(part for part in _TURN_SPACE.split(unicodedata.normalize("NFC", text)) if part)


def placeholder(session_id: str, attempt_key: str | None = None) -> str:
    """Create the minimal provider prompt."""
    marker = make_marker(session_id, attempt_key)
    return f"You are a voice avatar. Replies are generated externally. {marker}"
