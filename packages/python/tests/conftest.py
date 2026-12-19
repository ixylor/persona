"""Shared fixtures: record the live attempt key of every provider start."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from _live_keys import LIVE_KEYS

from ixylor_persona.config import ProviderName
from ixylor_persona.models import Session, SessionGrant
from ixylor_persona.server import PersonaServer


@pytest.fixture(autouse=True)
def _record_live_attempt_keys(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    original = PersonaServer._start

    async def start(self: PersonaServer, session: Session, provider: ProviderName) -> SessionGrant:
        grant = await original(self, session, provider)
        LIVE_KEYS[session.id] = session.attempts[-1].key
        return grant

    monkeypatch.setattr(PersonaServer, "_start", start)
    yield
    LIVE_KEYS.clear()
