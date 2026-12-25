"""Idle detection: one clock per call, on the server, told by the browser how long it is quiet."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator
from datetime import timedelta
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from pydantic import ValidationError
from test_review_highs import BRAIN, BRAIN_AUTH, Clock, bearer, brain_body, build, create, http
from test_session_control import DetachedStore

from ixylor_persona import (
    AnamSettings,
    BrainContext,
    IdleSettings,
    InMemoryStore,
    Persona,
    PersonaConfigError,
    PersonaServer,
    SessionEvent,
    build_persona,
)
from ixylor_persona.config import VoiceDetection
from ixylor_persona.models import Attempt, Session
from ixylor_persona.providers.anam import AnamAdapter, persona_voice_detection

IDLE = {"after_seconds": 60, "end_after_seconds": 30}


class Events:
    """Record what the application hears, with the details of each event."""

    def __init__(self) -> None:
        self.seen: list[SessionEvent] = []

    async def __call__(self, _sid: str | None, event: SessionEvent) -> None:
        self.seen.append(event)


def idle_server(
    idle: object = IDLE,
    *,
    clock: Clock | None = None,
    store: InMemoryStore | None = None,
    **options: Any,
) -> tuple[FastAPI, PersonaServer, Clock, Events]:
    clock = clock or Clock()
    events = Events()
    app, server, _, _ = build(
        clock,
        order=["tavus"],
        store=store or InMemoryStore(clock=clock),
        on_session_event=events,
        heartbeat_timeout_seconds=10_000,
        **options,
    )
    persona = server.personas["coach"].model_dump()
    server.set_persona({**persona, "idle": idle})
    return app, server, clock, events


def advance(clock: Clock, seconds: float) -> None:
    clock.now += timedelta(seconds=seconds)


async def beat(c: httpx.AsyncClient, sid: str, token: str, quiet: float | None) -> httpx.Response:
    body = None if quiet is None else {"quiet_seconds": quiet}
    return await c.post(f"/persona/sessions/{sid}/heartbeat", json=body, headers=bearer(token))


# --- settings ---------------------------------------------------------------------------


def _persona(**fields: Any) -> Persona:
    anam = AnamSettings(avatar_id="avatar", voice_id="voice")
    return build_persona(prompt="Coach.", providers=["anam"], anam=anam, **fields)


def test_idle_detection_is_off_by_default() -> None:
    assert _persona().idle is None
    assert _persona(idle=False).idle is None


def test_switching_it_on_uses_comfortable_times() -> None:
    idle = _persona(idle=True).idle
    assert idle is not None
    assert (idle.after_seconds, idle.end_after_seconds) == (180, 120)
    from_file = Persona.model_validate({**_persona().model_dump(), "idle": True})
    assert from_file.idle == idle


def test_the_application_can_ask_for_the_event_alone() -> None:
    idle = _persona(idle=IdleSettings(after_seconds=45, end_after_seconds=None)).idle
    assert idle is not None and idle.end_after_seconds is None


@pytest.mark.parametrize("field", ["after_seconds", "end_after_seconds"])
def test_times_too_short_to_answer_in_are_refused(field: str) -> None:
    with pytest.raises(PersonaConfigError, match="greater than or equal to 10"):
        IdleSettings(**{field: 9})
    with pytest.raises(ValidationError):
        Persona.model_validate({**_persona().model_dump(), "idle": {field: 9}})


def test_an_unknown_idle_setting_is_refused() -> None:
    with pytest.raises(ValidationError):
        Persona.model_validate({**_persona().model_dump(), "idle": {"seconds": 60}})


# --- the clock --------------------------------------------------------------------------


@pytest.mark.parametrize("store_type", [InMemoryStore, DetachedStore])
async def test_reports_idle_then_ends_the_call(store_type: type[InMemoryStore]) -> None:
    clock = Clock()
    app, server, clock, events = idle_server(clock=clock, store=store_type(clock=clock))
    async with http(app) as c:
        sid, token = await create(c)
        advance(clock, 59)
        assert (await beat(c, sid, token, 59)).json() == {"ok": True}
        advance(clock, 2)
        answer = (await beat(c, sid, token, 61)).json()
        assert answer["idle"] == {"ends_in_seconds": 30}
        advance(clock, 20)
        assert (await beat(c, sid, token, 81)).json()["idle"] == {"ends_in_seconds": 10}
        advance(clock, 10)
        over = await beat(c, sid, token, 91)
        assert over.status_code == 410
        assert over.json()["detail"] == {"error": "session_ended", "reason": "idle_timeout"}
        await server._hooks.idle()
        # A browser that missed the answer is told again.
        assert (await beat(c, sid, token, 95)).json()["detail"]["reason"] == "idle_timeout"
        session = await server.store.get(sid)
    assert events.seen == ["started", "idle", "ended"]
    assert events.seen[1].ends_in_seconds == 30
    assert events.seen[2].reason == "idle_timeout"
    assert session is not None and session.attempts[0].end_reason == "idle_timeout"


async def test_the_provider_is_stopped_when_the_call_ends_for_silence() -> None:
    clock = Clock()
    app, server, _, _ = build(clock, order=["tavus"], heartbeat_timeout_seconds=10_000)
    server.set_persona({**server.personas["coach"].model_dump(), "idle": IDLE})
    async with http(app) as c:
        sid, token = await create(c)
        advance(clock, 60)
        await beat(c, sid, token, 60)
        advance(clock, 30)
        assert (await beat(c, sid, token, 90)).status_code == 410
        await asyncio.gather(*server._background_tasks)
        session = await server.store.get(sid)
    assert session is not None and session.attempts[0].stop_state == "confirmed"


async def test_someone_who_comes_back_is_reported_and_a_later_silence_again() -> None:
    app, server, clock, events = idle_server()
    async with http(app) as c:
        sid, token = await create(c)
        advance(clock, 65)
        await beat(c, sid, token, 65)
        advance(clock, 25)
        assert (await beat(c, sid, token, 1)).json() == {"ok": True}
        advance(clock, 60)
        # The clock started anew: a full silence is needed, and the whole time is left again.
        assert (await beat(c, sid, token, 61)).json()["idle"] == {"ends_in_seconds": 30}
        await server._hooks.idle()
        assert events.seen == ["started", "idle", "active", "idle"]


async def test_the_event_alone_never_ends_the_call() -> None:
    app, server, clock, events = idle_server({"after_seconds": 60, "end_after_seconds": None})
    async with http(app) as c:
        sid, token = await create(c)
        for quiet in (60, 400, 800):
            advance(clock, quiet)
            answer = await beat(c, sid, token, quiet)
            assert answer.json()["idle"] == {"ends_in_seconds": None}
        await server._hooks.idle()
        assert events.seen == ["started", "idle"]
        assert events.seen[1].ends_in_seconds is None


async def test_without_the_setting_nothing_is_reported() -> None:
    app, server, clock, events = idle_server(None)
    async with http(app) as c:
        sid, token = await create(c)
        advance(clock, 800)
        assert (await beat(c, sid, token, 800)).json() == {"ok": True}
        await server._hooks.idle()
        assert events.seen == ["started"]


async def test_speech_that_only_holds_the_clock_delays_the_end() -> None:
    """The avatar asks "are you still there?": 5 seconds pass that are not silence."""
    app, _, clock, _ = idle_server()
    async with http(app) as c:
        sid, token = await create(c)
        advance(clock, 60)
        await beat(c, sid, token, 60)
        advance(clock, 30)
        assert (await beat(c, sid, token, 85)).json()["idle"] == {"ends_in_seconds": 5}
        advance(clock, 5)
        assert (await beat(c, sid, token, 90)).status_code == 410


async def test_a_browser_clock_that_jumps_cannot_end_a_call_early() -> None:
    app, _, clock, _ = idle_server()
    async with http(app) as c:
        sid, token = await create(c)
        advance(clock, 20)
        assert (await beat(c, sid, token, 90_000)).json() == {"ok": True}
        advance(clock, 40)
        assert (await beat(c, sid, token, 90_000)).json()["idle"] == {"ends_in_seconds": 30}
        advance(clock, 5)
        assert (await beat(c, sid, token, 90_000)).json()["idle"] == {"ends_in_seconds": 25}


async def test_claiming_activity_does_not_extend_the_call_beyond_its_limit() -> None:
    app, server, clock, events = idle_server()
    async with http(app) as c:
        sid, token = await create(c)
        advance(clock, server.personas["coach"].max_session_seconds)
        assert (await beat(c, sid, token, 0)).status_code == 200
        await server.sweep()
        assert (await beat(c, sid, token, 0)).json()["detail"] == {"error": "session_ended"}
        await server._hooks.idle()
    assert events.seen[-1] == "ended" and events.seen[-1].reason == "deadline"


async def test_the_time_left_is_never_longer_than_the_call_itself() -> None:
    app, server, clock, _ = idle_server({"after_seconds": 60, "end_after_seconds": 3000})
    async with http(app) as c:
        sid, token = await create(c)
        advance(clock, 60)
        left = (await beat(c, sid, token, 60)).json()["idle"]["ends_in_seconds"]
    assert left == server.personas["coach"].max_session_seconds - 60


async def test_an_answer_still_being_made_is_not_silence() -> None:
    release = asyncio.Event()

    async def slow(_ctx: BrainContext) -> AsyncIterator[str]:
        await release.wait()
        yield "Done."

    app, server, clock, events = idle_server(brain=slow)
    async with http(app) as c:
        sid, token = await create(c)
        body = brain_body(sid, "Look it up")
        asked = asyncio.create_task(c.post(BRAIN, json=body, headers=BRAIN_AUTH))
        async with asyncio.timeout(2):
            while not server._runs.answering(sid):
                await asyncio.sleep(0)
        advance(clock, 100)
        assert (await beat(c, sid, token, 100)).json() == {"ok": True}
        release.set()
        await asked
        await server._hooks.idle()
    assert "idle" not in events.seen


async def test_a_restarted_server_goes_on_where_the_old_one_stopped() -> None:
    clock = Clock()
    store = DetachedStore(clock=clock)
    app, server, clock, events = idle_server(clock=clock, store=store)
    async with http(app) as c:
        sid, token = await create(c)
        advance(clock, 60)
        await beat(c, sid, token, 60)
        await server._hooks.idle()
        again, second, _, later = idle_server(clock=clock, store=store)
        async with http(again) as c2:
            advance(clock, 10)
            assert (await beat(c2, sid, token, 70)).json()["idle"] == {"ends_in_seconds": 20}
            advance(clock, 20)
            assert (await beat(c2, sid, token, 90)).status_code == 410
            await second._hooks.idle()
    assert events.seen[:2] == ["started", "idle"]
    assert later.seen == ["ended"]


async def test_a_browser_that_cannot_tell_is_never_called_idle(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, clock, events = idle_server()
    async with http(app) as c:
        sid, token = await create(c)
        with caplog.at_level(logging.WARNING, logger="ixylor_persona"):
            for _ in range(3):
                advance(clock, 100)
                assert (await beat(c, sid, token, None)).json() == {"ok": True}
        await server._hooks.idle()
        assert events.seen == ["started"]
    assert [r.message for r in caplog.records].count("idle.browser_too_old") == 1


@pytest.mark.parametrize("body", ['{"quiet_seconds": -1}', '{"quiet_seconds": NaN}'])
async def test_nonsense_from_the_browser_is_refused(body: str) -> None:
    app, _, _, _ = idle_server()
    async with http(app) as c:
        sid, token = await create(c)
        answer = await c.post(
            f"/persona/sessions/{sid}/heartbeat",
            content=body,
            headers={**bearer(token), "Content-Type": "application/json"},
        )
    assert answer.status_code == 422


def test_events_are_still_plain_strings() -> None:
    event = SessionEvent("ended", reason="idle_timeout")
    assert event == "ended" and event in {"ended"} and f"{event}" == "ended"
    assert SessionEvent("started").reason is None


# --- the provider's own silence limit ---------------------------------------------------


@pytest.mark.parametrize(
    ("idle", "own", "sent"), [(None, None, 180), (True, None, 0), (True, 90, 90), (None, 90, 90)]
)
def test_anam_leaves_silence_to_the_sdk_unless_told_otherwise(
    idle: bool | None, own: float | None, sent: float
) -> None:
    anam = AnamSettings(
        avatar_id="avatar",
        voice_id="voice",
        voice_detection={"silence_before_session_end_seconds": own},  # type: ignore[arg-type]
    )
    persona = build_persona(prompt="Coach.", providers=["anam"], anam=anam, idle=bool(idle))
    session = Session("ps_" + "a" * 26, persona, "anam", attempts=[Attempt("anam")])
    config: Any = AnamAdapter("key", "llm").token_body(session, persona)["personaConfig"]
    assert config["voiceDetectionOptions"]["silenceBeforeSessionEndSeconds"] == sent


@pytest.mark.parametrize(
    ("idle", "own", "sent"), [(True, None, 0), (True, 30, 30), (False, None, 15)]
)
def test_anam_leaves_the_silence_to_idle_detection(
    idle: bool, own: float | None, sent: float
) -> None:
    persona = build_persona(
        prompt="Coach.",
        providers=["anam"],
        idle=idle,
        anam=AnamSettings(
            avatar_id="a",
            voice_id="v",
            voice_detection=VoiceDetection(silence_before_skip_turn_seconds=own),
        ),
    )
    assert persona_voice_detection(persona)["hands_free"]["silenceBeforeSkipTurnSeconds"] == sent
