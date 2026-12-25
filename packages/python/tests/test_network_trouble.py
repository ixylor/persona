"""Drops, lost answers and sleep, seen from the server."""

import pytest
from test_idle import Events, advance
from test_review_highs import Clock, bearer, build, create, http

from ixylor_persona.providers.base import AmbiguousStartError

BEAT = {"can_rejoin": True, "live_attempt": 1}
REJOIN = {
    "from_provider": "tavus",
    "reason": "network",
    "target": "tavus",
    "expected_attempt": 1,
}


@pytest.mark.parametrize("held", [False, True])
async def test_rejoin_to_a_provider_answering_5xx_moves_to_the_second(held: bool) -> None:
    clock, events = Clock(), Events()
    app, server, _, tavus = build(clock, order=["tavus", "anam"], on_session_event=events)
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        await c.post(f"{url}/heartbeat", json=BEAT, headers=headers)
        if held:
            advance(clock, 31)
            await server.sweep()
        tavus.start_errors = [AmbiguousStartError("503")]  # TavusAdapter: any 5xx or read timeout
        await c.post(f"{url}/failover", json=REJOIN, headers=headers)
        down = {"from_provider": "tavus", "reason": "provider_down"}
        second = await c.post(f"{url}/failover", json=down, headers=headers)
        assert second.status_code == 200 and second.json()["provider"] == "anam"


async def test_direct_failover_while_tavus_is_down_worked_and_works() -> None:
    """The same outage as 0.4.3 handled it: the browser asked for the next provider at once."""
    app, _, _, tavus = build(order=["tavus", "anam"])
    async with http(app) as c:
        sid, token = await create(c)
        tavus.start_errors = [AmbiguousStartError("503")]
        body = {"from_provider": "tavus", "reason": "media_stall", "expected_attempt": 1}
        answer = await c.post(f"/persona/sessions/{sid}/failover", json=body, headers=bearer(token))
        assert answer.json()["provider"] == "anam"


async def test_lost_rejoin_answer_and_a_longer_drop_can_still_rejoin() -> None:
    clock = Clock()
    app, server, _, _ = build(clock, order=["tavus", "anam"])
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        await c.post(f"{url}/heartbeat", json=BEAT, headers=headers)
        await c.post(f"{url}/failover", json=REJOIN, headers=headers)  # the answer is lost
        advance(clock, 31)
        await server.sweep()
        beat = await c.post(f"{url}/heartbeat", json={"can_rejoin": True}, headers=headers)
        assert beat.json()["rejoin"] is True
        again = await c.post(f"{url}/failover", json=REJOIN, headers=headers)
        assert again.status_code == 200, again.text


async def test_a_plain_failover_during_the_hold_is_not_refused() -> None:
    clock = Clock()
    app, server, _, _ = build(clock, order=["tavus", "anam"])
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        await c.post(f"{url}/heartbeat", json=BEAT, headers=headers)
        advance(clock, 31)
        await server.sweep()
        body = {"from_provider": "tavus", "reason": "daily_error", "expected_attempt": 1}
        answer = await c.post(f"{url}/failover", json=body, headers=headers)
        assert answer.status_code == 200, answer.text


async def test_idle_does_not_end_a_call_in_which_somebody_is_speaking() -> None:
    """The browser's clock stood still at 300.2 s when the user began to speak."""
    clock = Clock()
    app, server, _, _ = build(clock, order=["tavus"], heartbeat_timeout_seconds=1000)
    server.set_persona({**server.personas["coach"].model_dump(), "idle": True})
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}/heartbeat", bearer(token)
        advance(clock, 180)
        await c.post(url, json={**BEAT, "quiet_seconds": 180}, headers=headers)
        advance(clock, 119)
        await c.post(url, json={**BEAT, "quiet_seconds": 299}, headers=headers)
        advance(clock, 2)
        answer = await c.post(
            url, json={**BEAT, "quiet_seconds": 300.2, "speaking": True}, headers=headers
        )
        assert answer.status_code == 200, answer.text


@pytest.mark.parametrize("held", [False, True])
async def test_rejoin_5xx_then_provider_down_as_the_real_browser_sends_it(held: bool) -> None:
    clock = Clock()
    app, server, _, tavus = build(clock, order=["tavus", "anam"])
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        await c.post(f"{url}/heartbeat", json=BEAT, headers=headers)
        if held:
            advance(clock, 31)
            await server.sweep()
        tavus.start_errors = [AmbiguousStartError("503")]
        body = {
            "from_provider": "tavus",
            "reason": "network",
            "target": "tavus",
            "expected_attempt": 1,
        }
        first = await c.post(f"{url}/failover", json=body, headers=headers)
        assert first.status_code == 502
        down = {"from_provider": "tavus", "reason": "provider_down", "expected_attempt": 1}
        second = await c.post(f"{url}/failover", json=down, headers=headers)
        assert second.status_code == 200, second.text


@pytest.mark.parametrize("reason", ["replica_left", "provider_down"])
async def test_lost_failover_answer_and_a_longer_drop(reason: str) -> None:
    clock = Clock()
    app, server, _, _ = build(clock, order=["tavus", "anam"])
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        await c.post(f"{url}/heartbeat", json=BEAT, headers=headers)
        body = {"from_provider": "tavus", "reason": reason, "expected_attempt": 1}
        assert (await c.post(f"{url}/failover", json=body, headers=headers)).status_code == 200
        advance(clock, 31)
        await server.sweep()
        beat = await c.post(f"{url}/heartbeat", json={"can_rejoin": True}, headers=headers)
        assert beat.json()["rejoin"] is True
        again = await c.post(f"{url}/failover", json=body, headers=headers)
        assert again.status_code == 200, again.text


async def test_blocked_audio_is_silence_too() -> None:
    clock = Clock()
    app, server, _, _ = build(clock, order=["tavus"], heartbeat_timeout_seconds=9999)
    server.set_persona({**server.personas["coach"].model_dump(), "idle": True})
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}/heartbeat", bearer(token)
        status = 200
        for quiet in range(10, 800, 10):
            advance(clock, 10)
            answer = await c.post(
                url,
                json={
                    "can_rejoin": True,
                    "quiet_seconds": quiet,
                    "live_attempt": 1,
                    "blocked": True,
                },
                headers=headers,
            )
            status = answer.status_code
            if status == 410:
                break
        assert status == 410


async def test_the_next_provider_is_there_when_no_rejoin_is_left() -> None:
    clock = Clock()
    app, server, _, _ = build(clock, order=["tavus", "anam"])
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        for attempt in range(1, 8):
            beat = {"can_rejoin": True, "live_attempt": attempt}
            await c.post(f"{url}/heartbeat", json=beat, headers=headers)
            advance(clock, 31)
            await server.sweep()
            body = {
                "from_provider": "tavus",
                "reason": "network",
                "target": "tavus",
                "expected_attempt": attempt,
            }
            answer = await c.post(f"{url}/failover", json=body, headers=headers)
            if answer.status_code != 200:
                break
        assert (attempt, answer.status_code) == (6, 429)
        down = {"from_provider": "tavus", "reason": "provider_down", "expected_attempt": attempt}
        moved = await c.post(f"{url}/failover", json=down, headers=headers)
        assert (moved.status_code, moved.json()["provider"]) == (200, "anam")


@pytest.mark.parametrize("answered", [False, True])
async def test_a_manual_switch_during_a_drop_is_carried_out_once(answered: bool) -> None:
    clock = Clock()
    app, server, _, _ = build(clock, order=["tavus", "anam"])
    async with http(app) as c:
        sid, token = await create(c)
        url, headers = f"/persona/sessions/{sid}", bearer(token)
        await c.post(f"{url}/heartbeat", json=BEAT, headers=headers)
        body = {
            "from_provider": "tavus",
            "reason": "manual",
            "target": "anam",
            "expected_attempt": 1,
        }
        if answered:  # but the browser never got the answer
            await c.post(f"{url}/failover", json=body, headers=headers)
            await c.post(f"{url}/heartbeat", json={"can_rejoin": True}, headers=headers)
        advance(clock, 31)
        await server.sweep()
        moved = await c.post(f"{url}/failover", json=body, headers=headers)
        assert (moved.status_code, moved.json()["provider"]) == (200, "anam")
        session = await server.store.get(sid)
        assert session is not None
        assert session.manual_switches == 1
        assert sum(item.stop_state == "none" for item in session.attempts) == 1
