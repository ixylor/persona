"""The in-memory store measures session age with the server's injected clock."""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Literal

import pytest

from ixylor_persona import AnamSettings, InMemoryStore, PersonaServer, build_persona
from ixylor_persona.models import Session


class _Clock:
    def __init__(self, now: datetime) -> None:
        self.now = now

    def __call__(self) -> datetime:
        return self.now


def _session(created_at: datetime) -> Session:
    persona = build_persona(prompt="Be brief.", anam=AnamSettings(avatar_id="a", voice_id="v"))
    return Session(id="ps_" + "a" * 26, persona=persona, provider="anam", created_at=created_at)


async def _brain(ctx: object) -> AsyncIterator[str]:
    yield "ok"


@pytest.mark.asyncio
async def test_session_is_kept_while_younger_than_ttl_by_the_injected_clock() -> None:
    clock = _Clock(datetime(2020, 1, 1, tzinfo=UTC))
    store = InMemoryStore(ttl_seconds=60, clock=clock)
    session = _session(clock.now)
    await store.create(session)
    clock.now += timedelta(seconds=59)
    assert await store.get(session.id) is session


@pytest.mark.asyncio
async def test_settled_ended_session_is_pruned_once_older_than_ttl() -> None:
    clock = _Clock(datetime(2020, 1, 1, tzinfo=UTC))
    store = InMemoryStore(ttl_seconds=60, clock=clock)
    session = _session(clock.now)
    session.status = "ended"
    await store.create(session)
    clock.now += timedelta(seconds=61)
    assert await store.get(session.id) is None


@pytest.mark.asyncio
async def test_server_default_store_uses_the_server_clock() -> None:
    clock = _Clock(datetime(2020, 1, 1, tzinfo=UTC))
    server = PersonaServer(
        adapters={},
        brain=_brain,
        clock=clock,
        public_base_url="https://host",
        brain_secret="brain-secret",
    )
    session = _session(clock.now)
    await server.store.create(session)
    assert await server.store.get(session.id) is session


@pytest.mark.parametrize(
    ("status", "cleanup"), [("active", False), ("starting", False), ("ended", True)]
)
async def test_ttl_preserves_unsettled_sessions_and_budget_reservations(
    status: Literal["active", "starting", "ended"], cleanup: bool
) -> None:
    clock = _Clock(datetime(2020, 1, 1, tzinfo=UTC))
    store = InMemoryStore(ttl_seconds=60, clock=clock)
    session = _session(clock.now)
    session.status = status
    session.needs_cleanup = cleanup
    await store.create(session)
    clock.now += timedelta(seconds=61)
    assert await store.get(session.id) is session
    assert await store.list_active() == [session]
