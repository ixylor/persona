"""Attempt keys of each session's live provider attempt, recorded as servers start them.

Brain requests must carry the live attempt's marker (SPEC §5.1 item 3a), so test helpers that
build provider brain requests read the key recorded here (see ``conftest.py``).
"""

from __future__ import annotations

from ixylor_persona.marker import make_marker

LIVE_KEYS: dict[str, str] = {}


def live_marker(sid: str) -> str:
    """Marker naming the live attempt of ``sid`` (unkeyed if no attempt was started)."""
    return make_marker(sid, LIVE_KEYS.get(sid))
