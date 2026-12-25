"""RedisStore keeps the contract of a session store, and the limits across servers."""

from __future__ import annotations

import asyncio
import dataclasses
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from _several import PERSONA, REAL_REDIS, Redis, backends

from ixylor_persona import InMemoryStore, SessionStore
from ixylor_persona._shared import NotOwnerError
from ixylor_persona.config import Persona
from ixylor_persona.models import (
    Attempt,
    PendingCommit,
    PendingLine,
    Session,
    TranscriptTurn,
    _AttemptGrant,
)
from ixylor_persona.redis import RedisStore
from ixylor_persona.store import _TavusPalStore

NOW = datetime(2026, 12, 25, 12, tzinfo=UTC)
_ids = iter(range(10**6))


def new_session(**values: Any) -> Session:
    sid = f"ps_{next(_ids):026x}"
    return Session(sid, Persona.model_validate(PERSONA), "anam", **values)


def turn(text: str, source: Any = "brain") -> TranscriptTurn:
    return TranscriptTurn("user", text, "anam", source)


@pytest.fixture(params=["memory", "fake", "real"])
def store(request: pytest.FixtureRequest) -> Any:
    if request.param == "memory":
        return InMemoryStore()
    if request.param == "real" and not REAL_REDIS:
        pytest.skip("no real Redis")
    return Redis(request.param).store()


# The contract, the same for both stores


async def test_a_session_is_found_until_it_is_unknown(store: SessionStore) -> None:
    session = new_session()
    assert await store.get(session.id) is None
    await store.create(session)
    found = await store.get(session.id)
    assert found is not None and found.persona == session.persona


async def test_an_update_never_drops_turns_appended_meanwhile(store: SessionStore) -> None:
    session = new_session()
    await store.create(session)
    old = dataclasses.replace(session, history=[])
    await store.append_turn(session.id, turn("said meanwhile"))
    old.status = "ended"
    await store.update(old)
    found = await store.get(session.id)
    assert found is not None
    assert found.status == "ended"
    assert [t.text for t in found.history] == ["said meanwhile"]


async def test_turns_keep_their_order_across_sources(store: SessionStore) -> None:
    session = new_session()
    await store.create(session)
    sources = ["brain", "client", "provider", "brain", "client"]
    for number, source in enumerate(sources):
        await store.append_turn(session.id, turn(str(number), source))
    found = await store.get(session.id)
    assert found is not None
    assert [(t.text, t.source) for t in found.history] == [
        (str(number), source) for number, source in enumerate(sources)
    ]


async def test_the_same_words_twice_are_two_turns(store: SessionStore) -> None:
    session = new_session()
    await store.create(session)
    for _ in range(3):
        await store.append_turn(session.id, turn("Yes"))
    found = await store.get(session.id)
    assert found is not None and len(found.history) == 3


async def test_history_keeps_500_brain_turns_and_500_others(store: SessionStore) -> None:
    session = new_session()
    await store.create(session)
    for number in range(505):
        await store.append_turn(session.id, turn(f"b{number}"))
        await store.append_turn(session.id, turn(f"c{number}", "client"))
    found = await store.get(session.id)
    assert found is not None and len(found.history) == 1000
    assert found.history[0].text == "b5" and found.history[-1].text == "c504"


async def test_a_turn_for_an_unknown_session_is_an_error(store: SessionStore) -> None:
    with pytest.raises(KeyError):
        await store.append_turn("ps_" + "f" * 26, turn("hello"))


async def test_sessions_are_found_by_every_provider_attempt(store: SessionStore) -> None:
    session = new_session(attempts=[Attempt("anam", "first")])
    await store.create(session)
    session.attempts.append(Attempt("tavus", "second"))
    await store.update(session)
    for provider_id in ("first", "second"):
        found = await store.find_by_provider_session(provider_id)
        assert found is not None and found.id == session.id
    assert await store.find_by_provider_session("other") is None
    assert await store.find_by_provider_session("") is None


async def test_active_sessions_are_those_that_may_cost_money(store: SessionStore) -> None:
    running, ended, unstopped = new_session(), new_session(), new_session()
    for session in (running, ended, unstopped):
        await store.create(session)
    ended.status = unstopped.status = "ended"
    unstopped.needs_cleanup = True
    await store.update(ended)
    await store.update(unstopped)
    assert {s.id for s in await store.list_active()} == {running.id, unstopped.id}


async def test_the_pal_cache_keeps_the_128_used_last(store: Any) -> None:
    assert isinstance(store, _TavusPalStore)
    for number in range(130):
        await store.save_tavus_pal(f"d{number}", f"pal-{number}")
        await store.save_tavus_pal("d0", "pal-0")
    pals = await store.load_tavus_pals()
    assert len(pals) == 128 and pals["d0"] == "pal-0" and pals["d129"] == "pal-129"
    assert "d1" not in pals


# What only Redis has to do


def full_session() -> Session:
    grant = _AttemptGrant.model_validate(
        {
            "session_id": "ps_" + "a" * 26,
            "persona": "coach",
            "provider": "tavus",
            "attempt": 2,
            "remaining": [],
            "credentials": {
                "type": "tavus",
                "conversation_id": "c",
                "room_url": "https://room",
                "meeting_token": "t",
            },
            "client_config": {
                "start_timeout_ms": 1,
                "media_stall_ms": 1,
                "input_mode": "push_to_talk",
                "camera_to_provider": False,
                "ptt": {"tavus": {"participant_pause_sensitivity": "low"}},
            },
            "max_session_seconds": 60,
            "deadline_at": NOW,
        }
    )
    values: dict[str, Any] = {
        "metadata": {"nested": {"ü": [1, 2.5, None, True]}},
        "status": "ended",
        "attempts": [Attempt("anam", "one", NOW, NOW, "stall", "confirmed", "k" * 12, True)],
        "created_at": NOW,
        "last_heartbeat_at": NOW + timedelta(seconds=1),
        "grants": {"anam": grant},
        "deadline_at": NOW + timedelta(minutes=5),
        "needs_cleanup": True,
        "client_token_hash": "hash",
        "input_mode": "push_to_talk",
        "ptt_commits": [PendingCommit("t", "h", NOW, NOW, "key")],
        "lines": [PendingLine("l", "Still there?", True)],
        "idle_at": NOW,
        "idle_quiet_seconds": 12.5,
        "auth": {"user_id": "u", "roles": ["a"]},
        "manual_switches": 2,
        "_failover_request": (1, "anam", "manual", None),
        "_granted_attempt": 2,
        "can_rejoin": True,
        "reconnect_until": NOW,
        "network_back": True,
        "rejoins": 3,
        "live_since": NOW,
        "live_reported": True,
        "live_seconds": 4.25,
        "ending_soon_reported": True,
        "end_reason": "deadline",
    }
    return new_session(**values)


@backends
async def test_every_field_of_a_session_survives(backend: str) -> None:
    session = full_session()
    unset = [
        f.name
        for f in dataclasses.fields(Session)
        if f.name != "history"
        and f.default is not dataclasses.MISSING
        and getattr(session, f.name) == f.default
    ]
    assert unset == []  # a new field needs a value above
    store = Redis(backend).store()
    await store.create(session)
    said = TranscriptTurn(
        "assistant", "Hé\n[ok]", "tavus", "provider", True, NOW, {"duration": 1}, "server", "d:1"
    )
    await store.append_turn(session.id, said)
    found = await store.get(session.id)
    assert found is not None
    session.history = [said]
    assert found == session
    assert found.history[0]._delivery_id == "d:1"


@backends
async def test_what_comes_back_is_a_copy(backend: str) -> None:
    store = Redis(backend).store()
    session = new_session()
    await store.create(session)
    session.status = "ended"
    found = await store.get(session.id)
    assert found is not None and found.status == "active"


@backends
async def test_fields_of_a_newer_version_are_ignored(backend: str) -> None:
    redis = Redis(backend)
    store = redis.store()
    session = new_session(attempts=[Attempt("anam")])
    await store.create(session)
    name = f"{redis.namespace}:session:{session.id}"
    raw = await redis.client().get(name)
    newer = raw.replace(b'{"id"', b'{"later": 1, "id"', 1).replace(
        b'[{"provider"', b'[{"later": 2, "provider"', 1
    )
    assert newer.count(b"later") == 2
    await redis.client().set(name, newer)
    found = await store.get(session.id)
    assert found is not None and found.attempts == session.attempts


async def test_values_that_are_not_json_are_refused_with_a_reason() -> None:
    store = Redis("fake").store()
    with pytest.raises(TypeError, match="authorize"):
        await store.create(new_session(auth={"user": object()}))


@backends
async def test_a_turn_sent_twice_after_a_lost_answer_is_kept_once(backend: str) -> None:
    store = Redis(backend).store()
    session = new_session()
    await store.create(session)
    run = store._run

    async def twice(script: str, *args: object) -> Any:
        await run(script, *args)
        return await run(script, *args)

    store._run = twice  # type: ignore[method-assign]
    await store.append_turn(session.id, turn("once"))
    found = await store.get(session.id)
    assert found is not None and [t.text for t in found.history] == ["once"]


@backends
async def test_records_expire_and_leave_the_counters(backend: str) -> None:
    redis = Redis(backend)
    store = redis.store()
    session = new_session(status="starting", auth={"user_id": "u"})
    assert await store.admit(session, limit=1, user_limit=1) is None
    client = redis.client()
    async for name in client.scan_iter(f"{redis.namespace}:*:{session.id}"):
        assert 0 < await client.ttl(name) <= 86400
        await client.delete(name)
    # Its record ran out, as when every server was gone for a day.
    blocked = new_session(status="starting", auth={"user_id": "u"})
    assert await store.admit(blocked, limit=1, user_limit=1) is not None
    assert await store.take_calls() == ([], [])
    assert await store.admit(blocked, limit=1, user_limit=1) is None


@backends
async def test_user_ids_do_not_appear_in_key_names(backend: str) -> None:
    redis = Redis(backend)
    await redis.store().create(new_session(auth={"user_id": "ada@example.com"}))
    names = [name async for name in redis.client().scan_iter(f"{redis.namespace}:*")]
    assert names and not any(b"ada" in name for name in names)


# Limits


@backends
async def test_a_burst_on_several_servers_never_exceeds_the_limit(backend: str) -> None:
    redis = Redis(backend)
    stores = [redis.store() for _ in range(4)]
    answers = await asyncio.gather(
        *(
            stores[i % 4].admit(new_session(status="starting"), limit=7, user_limit=None)
            for i in range(60)
        )
    )
    assert answers.count(None) == 7
    assert set(answers) == {None, "budget_exceeded"}


@backends
async def test_a_place_is_free_again_once_the_stop_is_confirmed(backend: str) -> None:
    store = Redis(backend).store()
    first = new_session(status="starting")
    assert await store.admit(first, limit=1, user_limit=None) is None
    first.attempts.append(Attempt("anam"))
    assert await store.reserve(first, limit=1)  # uses the place it had
    first.status, first.needs_cleanup = "ended", True
    first.attempts[0].stop_state = "failed"
    await store.update(first)
    second = new_session(status="starting")
    assert await store.admit(second, limit=1, user_limit=None) == "budget_exceeded"
    first.attempts[0].stop_state, first.needs_cleanup = "confirmed", False
    await store.update(first)
    assert await store.admit(second, limit=1, user_limit=None) is None


@backends
async def test_a_refused_attempt_is_not_saved(backend: str) -> None:
    store = Redis(backend).store()
    session = new_session(attempts=[Attempt("anam", stop_state="pending")])
    await store.create(session)
    session.attempts.append(Attempt("tavus"))
    assert not await store.reserve(session, limit=1)
    found = await store.get(session.id)
    assert found is not None and len(found.attempts) == 1


@backends
async def test_the_user_limit_counts_calls_on_every_server(backend: str) -> None:
    redis = Redis(backend)
    one, two = redis.store(), redis.store()

    def of(user: str) -> Session:
        return new_session(status="starting", auth={"user_id": user})

    assert await one.admit(of("a"), limit=10, user_limit=1) is None
    assert await two.admit(of("a"), limit=10, user_limit=1) == "user_session_limit"
    assert await two.admit(of("b"), limit=10, user_limit=1) is None


@backends
async def test_one_call_nobody_opened_does_not_lock_its_user_out(backend: str) -> None:
    store = Redis(backend).store()
    unopened = [
        new_session(
            status="ended",
            needs_cleanup=True,
            auth={"user_id": "a"},
            attempts=[Attempt("anam", stop_state="pending")],
        )
        for _ in range(2)
    ]
    await store.create(unopened[0])
    fresh = new_session(status="starting", auth={"user_id": "a"})
    await store.create(unopened[1])
    assert await store.admit(fresh, limit=10, user_limit=1) == "user_session_limit"
    unopened[1].attempts[0].stop_state, unopened[1].needs_cleanup = "abandoned", False
    await store.update(unopened[1])
    assert await store.admit(fresh, limit=10, user_limit=1) is None


# Owners


@backends
async def test_only_the_owner_writes(backend: str) -> None:
    redis = Redis(backend)
    one, two = redis.store(), redis.store()
    session = new_session()
    await one.create(session)
    with pytest.raises(NotOwnerError):
        await two.update(session)
    with pytest.raises(NotOwnerError):
        await two.append_turn(session.id, turn("x"))
    session.attempts.append(Attempt("anam"))
    with pytest.raises(NotOwnerError):
        await two.reserve(session, limit=10)
    assert await one.own(session.id) and not await two.own(session.id)


@backends
async def test_a_call_moves_only_when_its_server_is_gone(backend: str) -> None:
    redis = Redis(backend)
    one, two = redis.store(), redis.store()
    await one._renew()
    session = new_session()
    await one.create(session)
    place = await two.place(session.id)
    assert (place.where, place.server) == ("elsewhere", one.server_id)
    assert (await one.place(session.id)).where == "here"
    for gone in ("another", one.server_id):  # nobody hears it, but it renewed its name just now
        assert (await two.place(session.id, gone=gone)).where == "elsewhere"
    await redis.client().delete(f"{redis.namespace}:server:{one.server_id}")
    assert (await one.place(session.id)).where == "here"  # still its own until somebody takes it
    place = await two.place(session.id)
    assert (place.where, place.server) == ("taken", one.server_id)
    with pytest.raises(NotOwnerError):
        await one.update(session)
    assert (await two.place("ps_" + "f" * 26)).where == "unknown"


@backends
async def test_two_servers_never_both_take_a_call(backend: str) -> None:
    redis = Redis(backend)
    session = new_session()
    await redis.store().create(session)
    others = [redis.store() for _ in range(5)]
    for store in others:
        await store._renew()
    places = await asyncio.gather(*(store.place(session.id) for store in others))
    assert [p.where for p in places].count("taken") == 1


@backends
async def test_a_call_is_handed_over_only_to_a_running_server(backend: str) -> None:
    redis = Redis(backend)
    one, two = redis.store(), redis.store()
    heard: list[bytes] = []
    await one.open(heard.append)
    await two.open(heard.append)
    session = new_session()
    await one.create(session)
    await two.leaving()
    assert await one.hand_over([session.id]) == [session.id]
    assert await one.own(session.id)
    two._state = "up"
    await two._renew()
    assert await one.hand_over([session.id]) == []
    assert not await one.own(session.id) and not await one.owned_elsewhere(session.id)
    assert await two.take_calls() == ([session.id], [(session.id, "")])
    assert await one.owned_elsewhere(session.id)
    await one.close()
    await two.close()
    assert heard == [b'{"kind":"take"}\n']  # so that it does not wait for its next sweep


@backends
async def test_a_call_is_not_handed_to_a_server_that_nobody_can_reach(backend: str) -> None:
    redis = Redis(backend)
    one, two = redis.store(), redis.store()
    await one._renew()
    await two._renew()  # its name is fresh, but it has no connection
    session = new_session()
    await one.create(session)
    assert await one.hand_over([session.id]) == [session.id]
    assert await one.own(session.id)


@backends
async def test_namespaces_do_not_see_each_other(backend: str) -> None:
    redis = Redis(backend)
    one = redis.store()
    other = RedisStore(client=redis.client(), namespace=redis.namespace + "-staging")
    session = new_session(status="starting")
    await one.admit(session, limit=1, user_limit=None)
    assert await other.get(session.id) is None
    assert await other.admit(new_session(), limit=1, user_limit=None) is None


async def test_only_one_server_gets_a_task() -> None:
    redis = Redis("fake")
    answers = await asyncio.gather(*(redis.store().first("stray:x", 60) for _ in range(5)))
    assert sorted(answers) == [False] * 4 + [True]


# Settings


@pytest.mark.parametrize(
    ("options", "message"),
    [
        ({}, "url or a client"),
        ({"url": "redis://x", "client": object()}, "url or a client"),
        ({"url": "redis://x", "namespace": ""}, "namespace"),
        ({"url": "redis://x", "namespace": "a b"}, "namespace"),
        ({"url": "redis://x", "ttl_seconds": 60}, "ttl_seconds"),
    ],
)
def test_wrong_settings_are_refused(options: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        RedisStore(**options)


def test_a_client_that_decodes_answers_is_refused() -> None:
    import redis.asyncio as aioredis

    with pytest.raises(ValueError, match="decode_responses"):
        RedisStore(client=aioredis.from_url("redis://x", decode_responses=True))
