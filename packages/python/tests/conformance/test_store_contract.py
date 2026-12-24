"""Store contract for in-memory and detached records."""

from copy import deepcopy
from pathlib import Path

import pytest

from ixylor_persona.config import load_personas
from ixylor_persona.models import Attempt, Session, TranscriptTurn
from ixylor_persona.store import InMemoryStore, SessionStore


class DetachedStore(InMemoryStore):
    """Simulate serialization at the store boundary."""

    async def create(self, session: Session) -> None:
        await super().create(deepcopy(session))

    async def update(self, session: Session) -> None:
        await super().update(deepcopy(session))

    async def get(self, session_id: str) -> Session | None:
        return deepcopy(await super().get(session_id))

    async def find_by_provider_session(self, provider_session_id: str) -> Session | None:
        return deepcopy(await super().find_by_provider_session(provider_session_id))

    async def list_active(self) -> list[Session]:
        return deepcopy(await super().list_active())


@pytest.fixture(params=[InMemoryStore, DetachedStore])
def store(request: pytest.FixtureRequest) -> SessionStore:
    """Supply the store implementation under test."""
    return request.param()


async def test_active_records_include_starts_and_pending_cleanup(store: SessionStore) -> None:
    persona = load_personas(Path(__file__).parents[1] / "personas")[0]
    start = Session("starting", persona, "anam", status="starting")
    active = Session("active", persona, "anam")
    pending = Session("pending", persona, "tavus", status="ended", needs_cleanup=True)
    pending.attempts = [
        Attempt("anam", "older", stop_state="pending"),
        Attempt("tavus", "last", stop_state="confirmed"),
    ]
    settled = Session("settled", persona, "anam", status="ended")
    for record in (start, active, pending, settled):
        await store.create(record)
    assert {record.id for record in await store.list_active()} == {"starting", "active", "pending"}
    matched = await store.find_by_provider_session("older")
    assert matched and matched.id == pending.id


async def test_updating_detached_session_cannot_overwrite_new_history(store: SessionStore) -> None:
    persona = load_personas(Path(__file__).parents[1] / "personas")[0]
    record = Session("session", persona, "anam")
    await store.create(record)
    stale = deepcopy(await store.get(record.id))
    assert stale is not None
    turn = TranscriptTurn("user", "hello", "anam", "brain")
    await store.append_turn(record.id, turn)
    stale.metadata["changed"] = True
    await store.update(stale)
    current = await store.get(record.id)
    assert current and current.history == [turn] and current.metadata == {"changed": True}
