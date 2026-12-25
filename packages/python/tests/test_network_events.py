"""Network recovery through the public routes, with an in-memory clock and providers."""

from datetime import timedelta

import pytest
from fastapi import Request
from test_idle import Events, advance
from test_review_highs import Clock, bearer, build, create, http

from ixylor_persona import SessionEvent


@pytest.mark.parametrize("capable", [False, True])
async def test_watchdog_stops_before_waiting_and_holds_the_budget(capable: bool) -> None:
    clock, events = Clock(), Events()
    app, server, _, tavus = build(
        clock, order=["tavus"], max_concurrent_sessions=1, on_session_event=events
    )
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        body = {"can_rejoin": True, "live_attempt": 1} if capable else None
        assert (await c.post(f"{url}/heartbeat", json=body, headers=headers)).status_code == 200
        advance(clock, 31)
        await server.sweep()
        assert tavus.stopped == ["c1"]
        if capable:
            assert (await c.post("/persona/sessions", json={"persona": "coach"})).status_code == 429
            await server._hooks.idle()
            assert events.seen == ["started", "live", "network_lost"]
            assert events.seen[-1].ends_in_seconds == 60
            advance(clock, 61)
            await server.sweep()
        assert (await c.post(f"{url}/heartbeat", json=body, headers=headers)).status_code == 410
        await server._hooks.idle()
        assert events.seen[-1] == "ended"
        assert events.seen[-1].reason == "heartbeat_lost"
        assert events.seen[-1].providers == ("tavus",)


async def test_rejoin_uses_its_own_quota_and_replays_the_same_grant() -> None:
    clock, events = Clock(), Events()
    app, server, anam, tavus = build(
        clock, order=["tavus", "anam"], max_switches_per_session=1, on_session_event=events
    )
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        await c.post(
            f"{url}/heartbeat", json={"can_rejoin": True, "live_attempt": 1}, headers=headers
        )
        advance(clock, 31)
        await server.sweep()
        answer = await c.post(f"{url}/heartbeat", json={"can_rejoin": True}, headers=headers)
        assert answer.json()["rejoin"] is True
        request = {"from_provider": "tavus", "reason": "network", "target": "tavus"}
        wrong = {**request, "target": "anam", "expected_attempt": 1}
        assert (await c.post(f"{url}/failover", json=wrong, headers=headers)).status_code == 409
        for attempt in range(1, 6):
            body = {**request, "expected_attempt": attempt}
            first = await c.post(f"{url}/failover", json=body, headers=headers)
            assert first.status_code == 200, first.text
            assert first.json()["provider"] == "tavus"
            assert (
                first.json()["max_session_seconds"]
                == server.personas["coach"].max_session_seconds - 31
            )
            again = await c.post(f"{url}/failover", json=body, headers=headers)
            assert again.json() == first.json()
        body = {**request, "expected_attempt": 6}
        assert (await c.post(f"{url}/failover", json=body, headers=headers)).status_code == 429
        assert anam.counter == 0
        assert tavus.stopped == ["c1", "c2", "c3", "c4", "c5"]
        current = await server.store.get(sid)
        assert current is not None and current.manual_switches == 0
        await c.post(f"{url}/end", headers=headers)
        assert tavus.stopped[-1] == "c6"
        await server._hooks.idle()
    assert events.seen.count("live") == events.seen.count("network_back") == 1
    assert events.seen.count("failover") == 5
    switched = events.seen[events.seen.index("failover")]
    assert (switched.provider, switched.from_provider, switched.reason) == (
        "tavus",
        "tavus",
        "network",
    )
    assert events.seen[-1].seconds == 31


async def test_ending_soon_is_delivered_once_to_the_application() -> None:
    clock, events = Clock(), Events()
    app, server, _, _ = build(
        clock, order=["tavus"], on_session_event=events, heartbeat_timeout_seconds=100
    )
    persona = server.personas["coach"].model_dump()
    server.set_persona({**persona, "max_session_seconds": 60, "ending_soon_seconds": 20})
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}/heartbeat", bearer(token)
        await c.post(url, json={"live_attempt": 1}, headers=headers)
        advance(clock, 41)
        assert (await c.post(url, json={"live_attempt": 1}, headers=headers)).json()[
            "ending_soon"
        ] == {"ends_in_seconds": 19}
        await c.post(url, json={"live_attempt": 1}, headers=headers)
        await server._hooks.idle()
        assert events.seen == ["started", "live", "ending_soon"]
        assert events.seen[-1].ends_in_seconds == 19


@pytest.mark.parametrize("end", ["browser", "server", "deadline", "disabled"])
async def test_waiting_counts_for_the_user_and_never_delays_end(end: str) -> None:
    async def authorize(_request: Request) -> dict[str, str]:
        return {"user_id": "one-user"}

    clock, events = Clock(), Events()
    app, server, _, tavus = build(
        clock,
        order=["tavus"],
        max_sessions_per_user=1,
        reconnect_seconds=0 if end == "disabled" else 60,
        authorize=authorize,
        on_session_event=events,
    )
    persona = server.personas["coach"].model_dump()
    server.set_persona({**persona, "max_session_seconds": 60})
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        beat = {"can_rejoin": True, "live_attempt": 1}
        await c.post(f"{url}/heartbeat", json=beat, headers=headers)
        advance(clock, 31)
        await server.sweep()
        if end != "disabled":
            limited = await c.post("/persona/sessions", json={"persona": "coach"})
            assert limited.status_code == 429
            assert limited.json()["error"] == "user_session_limit"
        if end == "browser":
            assert (await c.post(f"{url}/end", headers=headers)).status_code == 200
        elif end == "server":
            assert await server.end_session(sid, reason="admin") == "confirmed"
        elif end == "deadline":
            advance(clock, 29)
            await server.sweep()
        assert (await c.post(f"{url}/heartbeat", json=beat, headers=headers)).status_code == 410
        assert tavus.stopped == ["c1"]
        await server._hooks.idle()
        if end == "disabled":
            assert "network_lost" not in events.seen
        else:
            lost = events.seen[events.seen.index("network_lost")]
            assert lost.ends_in_seconds == 29


@pytest.mark.parametrize(("left", "reason"), [(1.5, "deadline"), (60, "ended")])
async def test_a_browser_that_ends_at_the_time_limit_reports_the_limit(
    left: float, reason: str
) -> None:
    told: list[str | None] = []

    async def on_event(_sid: str | None, event: SessionEvent) -> None:
        if event == "ended":
            told.append(event.reason)

    app, server, *_ = build(on_session_event=on_event)
    async with http(app) as client:
        sid, token = await create(client)
        session = await server.store.get(sid)
        assert session is not None
        session.deadline_at = server._clock() + timedelta(seconds=left)
        await client.post(f"/persona/sessions/{sid}/end", headers=bearer(token))
        await server._hooks.idle()
    assert told == [reason]
