"""Regression tests for independent review 3, server side (R1-R7, R9, R13, R14, R16, R18-R20).

Provider HTTP is mocked with respx, sleeps are injected, and assertions check the provider-side
effect (which ids were stopped, what bodies were sent) or the brain-side effect.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import hmac
import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import timedelta
from pathlib import Path
from typing import cast, get_args

import httpx
import pytest
import respx
from fastapi import FastAPI
from test_review2 import (
    BRAIN,
    BRAIN_AUTH,
    Clock,
    Provider,
    Recorder,
    build,
    create,
    http,
    stored,
    switch,
)

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona._logging import _JsonFormatter
from ixylor_persona.brain import Brain, ptt_text_hash
from ixylor_persona.cli import setup
from ixylor_persona.config import (
    SUPPORTED_PROVIDERS,
    Persona,
    ProviderName,
    load_personas,
    voice_parity_issues,
)
from ixylor_persona.marker import find_all_markers, placeholder
from ixylor_persona.models import Session
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.base import StopUnconfirmedError
from ixylor_persona.providers.tavus import TavusAdapter
from ixylor_persona.webhooks import verify_signature

FIXTURES = Path(__file__).parent / "personas"
ANAM_ID = "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19"
SID = "ps_" + "a" * 26


class Sleeps:
    """Injected sleep: records requested delays, never waits."""

    def __init__(self) -> None:
        self.calls: list[float] = []

    async def __call__(self, seconds: float) -> None:
        self.calls.append(seconds)


def anam(sleep: Sleeps | None = None, **kwargs: object) -> AnamAdapter:
    return AnamAdapter(
        "key",
        "llm",
        httpx.AsyncClient(),
        sleep=sleep or Sleeps(),
        **kwargs,  # type: ignore[arg-type]
    )


def persona(**changes: object) -> Persona:
    data: dict[str, object] = {
        "name": "coach",
        "prompt": "p",
        "greeting": "Hello.",
        "failover": {"order": ["anam", "tavus"]},
        "providers": {
            "anam": {"avatar_id": "a", "voice_id": "v"},
            "tavus": {
                "face_id": "f",
                "pal_id": "p",
                "tts": {"engine": "cartesia", "external_voice_id": "x"},
            },
        },
    }
    for path, value in changes.items():
        target = data
        *parents, leaf = path.split("__")
        for parent in parents:
            target = cast(dict[str, object], target.setdefault(parent, {}))
        target[leaf] = value
    return Persona.model_validate(data)


def events(caplog: pytest.LogCaptureFixture) -> list[object]:
    return [getattr(r, "event", None) for r in caplog.records]


def records(caplog: pytest.LogCaptureFixture, event: str) -> list[logging.LogRecord]:
    return [r for r in caplog.records if getattr(r, "event", None) == event]


def keyed_body(sid: str, key: str | None, user: str = "Hi") -> dict[str, object]:
    return {
        "model": "m",
        "stream": True,
        "messages": [
            {"role": "system", "content": placeholder(sid, key)},
            {"role": "user", "content": user},
        ],
    }


# --- R1 (#38): Anam stop 404 is inconclusive --------------------------------------------


STOP = f"https://api.anam.ai/v1/sessions/{ANAM_ID}/stop"
GET = f"https://api.anam.ai/v1/sessions/{ANAM_ID}"


@pytest.mark.asyncio
@respx.mock
async def test_anam_stop_200_is_confirmed_without_a_lookup() -> None:
    respx.post(STOP).mock(return_value=httpx.Response(200, json={}))
    lookup = respx.get(GET).mock(return_value=httpx.Response(200, json={}))
    await anam().stop(ANAM_ID)
    assert lookup.call_count == 0


@pytest.mark.asyncio
@respx.mock
async def test_anam_stop_404_is_confirmed_when_the_session_has_ended() -> None:
    respx.post(STOP).mock(return_value=httpx.Response(404))
    respx.get(GET).mock(
        return_value=httpx.Response(200, json={"id": ANAM_ID, "endTime": "2026-12-19T12:00:00Z"})
    )
    await anam().stop(ANAM_ID)


@pytest.mark.asyncio
@respx.mock
async def test_anam_stop_404_with_the_session_still_active_is_unconfirmed() -> None:
    respx.post(STOP).mock(return_value=httpx.Response(404))
    respx.get(GET).mock(return_value=httpx.Response(200, json={"id": ANAM_ID, "endTime": None}))
    with pytest.raises(StopUnconfirmedError):
        await anam().stop(ANAM_ID)


@pytest.mark.asyncio
@respx.mock
async def test_anam_stop_404_with_an_unanswerable_lookup_is_unconfirmed() -> None:
    respx.post(STOP).mock(return_value=httpx.Response(404))
    respx.get(GET).mock(return_value=httpx.Response(404))
    with pytest.raises(StopUnconfirmedError):
        await anam().stop(ANAM_ID)


@pytest.mark.asyncio
@respx.mock
async def test_anam_stop_retries_503_after_its_retry_after() -> None:
    sleeps = Sleeps()
    respx.post(STOP).mock(
        side_effect=[httpx.Response(503, headers={"Retry-After": "2"}), httpx.Response(200)]
    )
    await anam(sleeps).stop(ANAM_ID)
    assert sleeps.calls == [2.0]


@pytest.mark.asyncio
@respx.mock
async def test_anam_stop_does_not_wait_past_its_deadline_for_retry_after() -> None:
    sleeps = Sleeps()
    respx.post(STOP).mock(return_value=httpx.Response(503, headers={"Retry-After": "60"}))
    with pytest.raises(httpx.HTTPStatusError):
        await anam(sleeps, stop_deadline_seconds=8.0).stop(ANAM_ID)
    assert sleeps.calls == []


@pytest.mark.asyncio
@respx.mock
async def test_anam_stop_retries_502_with_backoff() -> None:
    sleeps = Sleeps()
    respx.post(STOP).mock(
        side_effect=[httpx.Response(502), httpx.Response(502), httpx.Response(200)]
    )
    await anam(sleeps).stop(ANAM_ID)
    assert sleeps.calls == [0.5, 1.0]


class UnconfirmedOnce(Provider):
    """Anam-like provider whose first stop is inconclusive (404, session still listed)."""

    def __init__(self, name: ProviderName, failures: int = 1) -> None:
        super().__init__(name)
        self.failures = failures

    async def stop(self, provider_session_id: str) -> None:
        if self.failures:
            self.failures -= 1
            raise StopUnconfirmedError("still active")
        await super().stop(provider_session_id)


@pytest.mark.asyncio
async def test_inconclusive_stop_keeps_the_attempt_tracked_budgeted_and_retried() -> None:
    clock = Clock()
    app, server, _, _, _ = build(order=["tavus"], clock=clock, max_concurrent_sessions=1)
    flaky = UnconfirmedOnce("tavus")
    server._adapters["tavus"] = flaky
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        response = await c.post(f"/persona/sessions/{sid}/end")
        assert response.json()["stop"] == "pending"
        session = await stored(server, sid)
        assert session.attempts[0].stop_state == "failed" and session.needs_cleanup
        # Still counted: a second session would exceed the budget of one.
        blocked = await c.post("/persona/sessions", json={"persona": "coach"})
        assert blocked.status_code == 429
        await server._sweep_heartbeats()
    assert flaky.stopped == ["c1"]
    assert (await stored(server, sid)).attempts[0].stop_state == "confirmed"


@pytest.mark.asyncio
async def test_unconfirmed_stop_is_given_up_only_after_provider_caps_expire(
    caplog: pytest.LogCaptureFixture,
) -> None:
    clock = Clock()
    app, server, _, _, _ = build(order=["tavus"], clock=clock)
    flaky = UnconfirmedOnce("tavus", failures=100)
    server._adapters["tavus"] = flaky
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await c.post(f"/persona/sessions/{sid}/end")
    clock.now += timedelta(seconds=600)
    await server._sweep_heartbeats()
    assert (await stored(server, sid)).attempts[0].stop_state == "failed"
    clock.now += timedelta(seconds=900 + 120 + 61)
    with caplog.at_level(logging.WARNING, logger="ixylor_persona"):
        await server._sweep_heartbeats()
    session = await stored(server, sid)
    assert session.attempts[0].stop_state == "abandoned" and not session.needs_cleanup
    assert "provider.stop.expired" in events(caplog)


# --- R2 (#39): bounded, exception-isolated hook dispatcher ------------------------------


@pytest.mark.asyncio
async def test_throwing_started_hook_still_returns_the_grant(
    caplog: pytest.LogCaptureFixture,
) -> None:
    async def hook(sid: str | None, event: str) -> None:
        raise RuntimeError("app bug")

    app, server, _, _, _ = build(on_session_event=hook)
    with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
        async with http(app) as c:
            grant = await create(c)
            await server._hooks.idle()
            assert grant["provider"] == "anam"
            assert (await stored(server, str(grant["session_id"]))).status == "active"
    assert "hook.failed" in events(caplog)


@pytest.mark.asyncio
async def test_hanging_started_hook_neither_delays_nor_loses_the_grant(
    caplog: pytest.LogCaptureFixture,
) -> None:
    async def hook(sid: str | None, event: str) -> None:
        await asyncio.Event().wait()

    app, server, _, _, _ = build(on_session_event=hook)
    server._hooks.timeout = 0.01
    with caplog.at_level(logging.WARNING, logger="ixylor_persona"):
        async with http(app) as c:
            grant = await asyncio.wait_for(create(c), 1)
        await server._hooks.idle()
    assert grant["provider"] == "anam"
    assert "hook.timeout" in events(caplog)


@pytest.mark.asyncio
async def test_throwing_failover_hook_keeps_the_created_provider() -> None:
    async def hook(sid: str | None, event: str) -> None:
        if event == "failover":
            raise RuntimeError("app bug")

    app, server, _, tavus, _ = build(on_session_event=hook)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        response = await switch(c, sid, "anam", "tavus")
        assert response.status_code == 200 and response.json()["provider"] == "tavus"
        assert tavus.stopped == []
        session = await stored(server, sid)
        assert session.provider == "tavus" and session.attempts[-1].stop_state == "none"


@pytest.mark.asyncio
async def test_watchdog_stops_the_provider_before_the_ended_hook_runs() -> None:
    clock = Clock()
    seen_stops: list[list[str]] = []
    app, server, _, tavus, _ = build(order=["tavus"], clock=clock)

    async def hook(sid: str | None, event: str) -> None:
        if event == "ended":
            seen_stops.append(list(tavus.stopped))
            await asyncio.Event().wait()  # a hanging hook must not block cleanup

    server._on_event = hook
    server._hooks.timeout = 0.01
    async with http(app) as c:
        await create(c)
        clock.now += timedelta(seconds=31)
        await asyncio.wait_for(server._sweep_heartbeats(), 1)
        assert tavus.stopped == ["c1"]
        await server._hooks.idle()
        assert seen_stops == [["c1"]]


# --- R3 (#40): cleanup deadlines and bounded concurrency --------------------------------


class Hanging(Provider):
    """Provider whose stop of the listed ids waits for ``release``."""

    def __init__(self, name: ProviderName, hang: set[str] | None = None) -> None:
        super().__init__(name)
        self.hang = hang
        self.release = asyncio.Event()
        self.in_flight = 0
        self.max_in_flight = 0
        self.stopped_event = asyncio.Event()

    async def stop(self, provider_session_id: str) -> None:
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)
        try:
            if self.hang is None or provider_session_id in self.hang:
                await self.release.wait()
            await super().stop(provider_session_id)
            self.stopped_event.set()
        finally:
            self.in_flight -= 1


@asynccontextmanager
async def lost_sessions(count: int, provider: Hanging) -> AsyncIterator[PersonaServer]:
    clock = Clock()
    app, server, _, _, _ = build(order=["tavus"], clock=clock, max_concurrent_sessions=count)
    server._adapters["tavus"] = provider
    async with http(app) as c:
        for _ in range(count):
            await create(c)
        clock.now += timedelta(seconds=31)
        try:
            yield server
        finally:
            provider.release.set()


@pytest.mark.asyncio
async def test_one_unreachable_provider_stop_does_not_delay_other_sessions() -> None:
    provider = Hanging("tavus", hang={"c1"})
    async with lost_sessions(2, provider) as server:
        sweep = asyncio.create_task(server._sweep_heartbeats())
        await asyncio.wait_for(provider.stopped_event.wait(), 1)
        assert provider.stopped == ["c2"] and not sweep.done()
        provider.release.set()
        await asyncio.wait_for(sweep, 1)
        assert sorted(provider.stopped) == ["c1", "c2"]


@pytest.mark.asyncio
async def test_cleanup_deadline_bounds_a_hanging_stop(caplog: pytest.LogCaptureFixture) -> None:
    provider = Hanging("tavus")
    async with lost_sessions(1, provider) as server:
        server._cleanup_deadline_seconds = 0.05
        with caplog.at_level(logging.ERROR, logger="ixylor_persona"):
            await asyncio.wait_for(server._sweep_heartbeats(), 1)
        session = (await server.store.list_active())[0]
        assert session.attempts[0].stop_state == "failed" and session.needs_cleanup
        failed = records(caplog, "provider.stop.failed")
        assert failed and getattr(failed[0], "error_class", None) == "TimeoutError"


@pytest.mark.asyncio
async def test_sweep_concurrency_is_bounded() -> None:
    provider = Hanging("tavus")
    async with lost_sessions(12, provider) as server:
        sweep = asyncio.create_task(server._sweep_heartbeats())
        for _ in range(200):
            await asyncio.sleep(0)
        assert provider.in_flight == 8
        provider.release.set()
        await asyncio.wait_for(sweep, 1)
        assert provider.max_in_flight == 8 and len(provider.stopped) == 12


# --- R4 (#41): Anam data retention -------------------------------------------------------


def test_anam_token_disables_recording_and_keeps_transcripts_by_default() -> None:
    p = persona()
    body = AnamAdapter("k", "llm").token_body(Session(SID, p, "anam"), p)
    assert body["sessionOptions"] == {"dataRetention": {"recording": False, "transcripts": True}}


def test_anam_transcript_and_recording_retention_are_configurable() -> None:
    p = persona(providers__anam__data_retention={"recording": True, "transcripts": False})
    body = AnamAdapter("k", "llm").token_body(Session(SID, p, "anam"), p)
    assert body["sessionOptions"] == {"dataRetention": {"recording": True, "transcripts": False}}


# --- R5 (#42): Anam push-to-talk tuning ---------------------------------------------------


@pytest.mark.asyncio
async def test_grant_carries_both_anam_voice_detection_sets() -> None:
    app, _, _, _, _ = build()  # coach.yaml sets end_of_speech_sensitivity 0.5 only
    async with http(app) as c:
        grant = await create(c)
    ptt = cast(dict[str, object], cast(dict[str, object], grant["client_config"])["ptt"])
    assert ptt["anam"] == {
        "push_to_talk": {
            "endOfSpeechSensitivity": 0.5,
            "silenceBeforeAutoEndTurnSeconds": 0.8,
            "silenceBeforeSkipTurnSeconds": 0,
        },
        "hands_free": {
            "endOfSpeechSensitivity": 0.5,
            "silenceBeforeAutoEndTurnSeconds": 5,
            "silenceBeforeSkipTurnSeconds": 15,
        },
    }
    assert ptt["tavus"] == {"participant_pause_sensitivity": "high"}


def test_hands_free_set_uses_configured_values_and_omits_unset_sensitivity() -> None:
    p = persona(
        providers__anam__voice_detection={
            "silence_before_auto_end_turn_seconds": 2,
            "silence_before_skip_turn_seconds": 30,
        }
    )
    sets = PersonaServer._ptt_config(p)["anam"]
    assert sets == {
        "push_to_talk": {
            "endOfSpeechSensitivity": 0.7,
            "silenceBeforeAutoEndTurnSeconds": 2,
            "silenceBeforeSkipTurnSeconds": 0,
        },
        "hands_free": {"silenceBeforeAutoEndTurnSeconds": 2, "silenceBeforeSkipTurnSeconds": 30},
    }


def test_token_voice_detection_follows_the_initial_input_mode() -> None:
    p = persona()
    session = Session(SID, p, "anam")
    session.input_mode = "push_to_talk"
    ptt = AnamAdapter("k", "llm").token_body(session, p)["personaConfig"]
    assert cast(dict[str, object], ptt)["voiceDetectionOptions"] == {
        "endOfSpeechSensitivity": 0.7,
        "silenceBeforeAutoEndTurnSeconds": 0.8,
        "silenceBeforeSkipTurnSeconds": 0,
        "silenceBeforeSessionEndSeconds": 180,
    }
    session.input_mode = "hands_free"
    free = AnamAdapter("k", "llm").token_body(session, p)["personaConfig"]
    assert cast(dict[str, object], free)["voiceDetectionOptions"] == {
        "silenceBeforeAutoEndTurnSeconds": 5,
        "silenceBeforeSkipTurnSeconds": 15,
        "silenceBeforeSessionEndSeconds": 180,
    }


@pytest.mark.parametrize("value", [-1, 901])
def test_skip_turn_silence_is_range_checked(value: int) -> None:
    with pytest.raises(ValueError, match="silence_before_skip_turn_seconds"):
        persona(providers__anam__voice_detection={"silence_before_skip_turn_seconds": value})


# --- R6 (#43): greeting only before the first created attempt ----------------------------


class GreetingRecorder(Provider):
    """Records the greeting each start was asked to speak."""

    def __init__(self, name: ProviderName) -> None:
        super().__init__(name)
        self.greetings: list[str | None] = []

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        self.greetings.append(persona.greeting)
        return await super().start(session, persona)


@pytest.mark.asyncio
async def test_first_attempt_greets_and_a_switched_attempt_does_not() -> None:
    app, server, _, _, _ = build()
    a, t = GreetingRecorder("anam"), GreetingRecorder("tavus")
    server._adapters.update({"anam": a, "tavus": t})
    async with http(app) as c:
        grant = await create(c)
        sid = str(grant["session_id"])
        switched = (await switch(c, sid, "anam", "tavus")).json()
        back = (await switch(c, sid, "tavus", "anam")).json()
    assert cast(dict[str, object], grant["client_config"])["greeting"] is True
    assert switched["client_config"]["greeting"] is False
    assert back["client_config"]["greeting"] is False
    assert a.greetings == ["Hello.", None] and t.greetings == [None]


@pytest.mark.asyncio
async def test_fallback_greets_when_the_primary_was_never_created() -> None:
    app, server, _, _, _ = build()
    a, t = GreetingRecorder("anam"), GreetingRecorder("tavus")
    a.start_errors.append(RuntimeError("429"))
    server._adapters.update({"anam": a, "tavus": t})
    async with http(app) as c:
        grant = await create(c)
    assert grant["provider"] == "tavus"
    assert cast(dict[str, object], grant["client_config"])["greeting"] is True
    assert t.greetings == ["Hello."]


def test_no_greeting_means_anam_skips_it_and_tavus_sends_none() -> None:
    p = persona(greeting=None)
    config = cast(
        dict[str, object],
        AnamAdapter("k", "llm").token_body(Session(SID, p, "anam"), p)["personaConfig"],
    )
    assert config["skipGreeting"] is True and "initialMessage" not in config
    body = TavusAdapter("k", "b", "cb", "https://h").conversation_body(
        Session(SID, p, "tavus"), p, "pal"
    )
    assert "custom_greeting" not in body


# --- R7 (#44): brain admission bound to the live attempt ---------------------------------


@pytest.mark.asyncio
async def test_brain_request_of_a_superseded_attempt_is_rejected_before_history(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, _, _, recorder = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        old_key = (await stored(server, sid)).attempts[0].key
        await switch(c, sid, "anam", "tavus")
        with caplog.at_level(logging.INFO, logger="ixylor_persona"):
            response = await c.post(BRAIN, json=keyed_body(sid, old_key), headers=BRAIN_AUTH)
    assert response.status_code == 200
    assert '"content"' not in response.text
    assert recorder.calls == 0 and (await stored(server, sid)).history == []
    assert "brain.rejected_stale" in events(caplog)


@pytest.mark.asyncio
async def test_brain_request_of_the_live_attempt_is_answered_by_its_provider() -> None:
    seen: list[BrainContext] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        seen.append(ctx)
        yield "ok"

    app, server, _, _, _ = build(brain=brain)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        await switch(c, sid, "anam", "tavus")
        key = (await stored(server, sid)).attempts[-1].key
        response = await c.post(BRAIN, json=keyed_body(sid, key), headers=BRAIN_AUTH)
    assert "ok" in response.text
    assert [ctx.provider for ctx in seen] == ["tavus"]


@pytest.mark.asyncio
async def test_brain_request_with_conflicting_markers_is_rejected(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, server, _, _, recorder = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        key = (await stored(server, sid)).attempts[0].key
        body = keyed_body(sid, key)
        messages = cast(list[dict[str, str]], body["messages"])
        messages.insert(0, {"role": "system", "content": placeholder(sid, "0" * 12)})
        with caplog.at_level(logging.INFO, logger="ixylor_persona"):
            response = await c.post(BRAIN, json=body, headers=BRAIN_AUTH)
    assert response.status_code == 200 and recorder.calls == 0
    assert (await stored(server, sid)).history == []
    assert "brain.rejected_ambiguous" in events(caplog)


@pytest.mark.asyncio
async def test_brain_request_without_an_attempt_key_is_rejected_for_keyed_sessions() -> None:
    app, server, _, _, recorder = build()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        response = await c.post(BRAIN, json=keyed_body(sid, None), headers=BRAIN_AUTH)
    assert response.status_code == 200 and recorder.calls == 0
    assert (await stored(server, sid)).history == []


@pytest.mark.asyncio
async def test_stale_attempt_never_consumes_a_push_to_talk_commit() -> None:
    app, server, _, _, recorder = build(mode="push_to_talk")
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        old_key = (await stored(server, sid)).attempts[0].key
        await switch(c, sid, "anam", "tavus")
        await c.post(
            f"/persona/sessions/{sid}/turn",
            json={"action": "commit", "turn_id": "t1", "text_sha256": ptt_text_hash("Hi")},
        )
        await c.post(BRAIN, json=keyed_body(sid, old_key), headers=BRAIN_AUTH)
    assert recorder.calls == 0
    assert [c.turn_id for c in (await stored(server, sid)).ptt_commits] == ["t1"]


def test_find_all_markers_returns_every_marker_in_order() -> None:
    text = placeholder(SID, "a" * 12) + " " + placeholder(SID)
    assert find_all_markers(text) == [(SID, "a" * 12), (SID, None)]


# --- R9 (#46): private Tavus rooms ---------------------------------------------------------


def test_tavus_conversation_admits_one_human_and_the_face() -> None:
    p = persona()
    body = TavusAdapter("k", "b", "cb", "https://h").conversation_body(
        Session(SID, p, "tavus"), p, "pal"
    )
    assert body["max_participants"] == 2


# --- R13 (#50): Anam listing filters ----------------------------------------------------


def anam_entry(identifier: str, **fields: object) -> dict[str, object]:
    entry: dict[str, object] = {
        "id": identifier,
        "clientLabel": "ixylor-persona",
        "personaConfig": {"systemPrompt": placeholder(SID, "b" * 12)},
        "startTime": "2020-01-01T00:00:00Z",
        "endTime": None,
    }
    entry.update(fields)
    return entry


@pytest.mark.asyncio
@respx.mock
async def test_anam_listing_asks_for_active_sdk_sessions_and_pages_through_meta() -> None:
    route = respx.get("https://api.anam.ai/v1/sessions").mock(
        side_effect=[
            httpx.Response(
                200,
                json={
                    "data": [
                        anam_entry("old-but-active"),
                        anam_entry("foreign", clientLabel="other-app"),
                    ],
                    "meta": {"currentPage": 1, "lastPage": 2, "next": 2},
                },
            ),
            httpx.Response(
                200,
                json={
                    "data": [anam_entry("ended", endTime="2026-12-19T12:00:00Z")],
                    "meta": {"currentPage": 2, "lastPage": 2, "next": None},
                },
            ),
        ]
    )
    listed = await anam(api_key_id="key-1").list_active()
    assert [item["provider_session_id"] for item in listed] == ["old-but-active"]
    params = [dict(call.request.url.params) for call in route.calls]
    assert params == [
        {"perPage": "100", "page": "1", "active": "true", "search": "ixylor-persona",
         "apiKeyId": "key-1"},
        {"perPage": "100", "page": "2", "active": "true", "search": "ixylor-persona",
         "apiKeyId": "key-1"},
    ]  # fmt: skip


@pytest.mark.asyncio
@respx.mock
async def test_anam_listing_omits_api_key_filter_when_not_configured() -> None:
    route = respx.get("https://api.anam.ai/v1/sessions").mock(
        return_value=httpx.Response(200, json={"data": [], "meta": {"next": None}})
    )
    await anam().list_active()
    assert "apiKeyId" not in dict(route.calls[0].request.url.params)


# --- R14 (#51): provider reconciliation metadata ------------------------------------------


TRANSCRIPT = f"https://api.anam.ai/v1/sessions/{ANAM_ID}/transcript"


@pytest.mark.asyncio
@respx.mock
async def test_anam_transcript_retries_while_in_progress_and_keeps_provider_timing() -> None:
    sleeps = Sleeps()
    respx.get(TRANSCRIPT).mock(
        side_effect=[
            httpx.Response(404, json={"code": "transcript_in_progress"}),
            httpx.Response(
                200,
                json={
                    "messages": [
                        {
                            "role": "persona",
                            "message": "Hello",
                            "timestamp": "2026-12-19T12:00:01Z",
                            "speakingDurationSeconds": 1.5,
                            "wasInterrupted": True,
                        }
                    ]
                },
            ),
        ]
    )
    turns = await anam(sleeps).fetch_transcript(ANAM_ID)
    assert sleeps.calls == [1.0]
    assert turns is not None and turns[0].interrupted
    assert turns[0].provider_meta == {
        "timestamp": "2026-12-19T12:00:01Z",
        "speaking_duration_seconds": 1.5,
        "was_interrupted": True,
    }


@pytest.mark.asyncio
@respx.mock
async def test_anam_transcript_retry_is_bounded() -> None:
    sleeps = Sleeps()
    respx.get(TRANSCRIPT).mock(
        return_value=httpx.Response(404, json={"code": "transcript_in_progress"})
    )
    assert await anam(sleeps).fetch_transcript(ANAM_ID) is None
    assert sleeps.calls == [1.0, 2.0, 4.0]


@pytest.mark.asyncio
@respx.mock
async def test_anam_transcript_not_recorded_is_not_retried() -> None:
    sleeps = Sleeps()
    respx.get(TRANSCRIPT).mock(
        return_value=httpx.Response(404, json={"code": "transcript_not_recorded"})
    )
    assert await anam(sleeps).fetch_transcript(ANAM_ID) is None
    assert sleeps.calls == []


TAVUS_ENTRY = {
    "role": "assistant",
    "content": "Hi there",
    "timestamp": 1766145600.5,
    "seconds_from_start": 3.25,
    "duration": 1.0,
    "inference_id": "inf-1",
}
TAVUS_META = {
    "timestamp": 1766145600.5,
    "seconds_from_start": 3.25,
    "duration": 1.0,
    "inference_id": "inf-1",
}


@pytest.mark.asyncio
async def test_tavus_transcript_webhook_keeps_provider_timing_out_of_brain_history() -> None:
    seen: list[BrainContext] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        seen.append(ctx)
        yield "ok"

    app, server, _, _, _ = build(order=["tavus"], brain=brain)
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        raw = json.dumps(
            {
                "conversation_id": "c1",
                "event_type": "application.transcription_ready",
                "timestamp": "t",
                "properties": {"transcript": [TAVUS_ENTRY]},
            }
        ).encode()
        signature = hmac.new(b"callback-secret", raw, hashlib.sha256).hexdigest()
        hook = await c.post(
            "/persona/webhooks/tavus", content=raw, headers={"x-tavus-signature": signature}
        )
        assert hook.status_code == 200
        key = (await stored(server, sid)).attempts[-1].key
        await c.post(BRAIN, json=keyed_body(sid, key, "next"), headers=BRAIN_AUTH)
    provider_turns = [t for t in (await stored(server, sid)).history if t.source == "provider"]
    assert provider_turns[0].provider_meta == TAVUS_META
    assert seen[0].messages == [{"role": "user", "content": "next"}]


@pytest.mark.asyncio
@respx.mock
async def test_tavus_fetched_transcript_keeps_provider_timing() -> None:
    respx.get("https://tavusapi.com/v2/conversations/c1").mock(
        return_value=httpx.Response(
            200,
            json={
                "events": [
                    {
                        "event_type": "application.transcription_ready",
                        "properties": {"transcript": [TAVUS_ENTRY]},
                    }
                ]
            },
        )
    )
    adapter = TavusAdapter("k", "b", "cb", "https://h", client=httpx.AsyncClient())
    turns = await adapter.fetch_transcript("c1")
    assert turns is not None and turns[0].provider_meta == TAVUS_META


# --- R16 (#53): voice parity and private Tavus voices ------------------------------------


def test_voice_source_vendor_is_validated() -> None:
    with pytest.raises(ValueError, match="voice_source"):
        persona(providers__anam__voice_source={"vendor": "acme", "voice_id": "x"})


def test_legacy_voice_source_provider_key_is_still_accepted() -> None:
    p = persona(providers__anam__voice_source={"provider": "cartesia", "voice_id": "x"})
    assert p.providers.anam is not None and p.providers.anam.voice_source is not None
    assert p.providers.anam.voice_source.vendor == "cartesia"


def test_parity_issues_for_fish_mismatch_missing_and_matching_voices() -> None:
    fish = persona(providers__anam__voice_source={"vendor": "fish", "voice_id": "x"})
    assert [level for level, _ in voice_parity_issues(fish)] == ["error"]
    other = persona(providers__anam__voice_source={"vendor": "cartesia", "voice_id": "y"})
    assert [level for level, _ in voice_parity_issues(other)] == ["warning"]
    model = persona(
        providers__anam__voice_source={"vendor": "cartesia", "voice_id": "x", "model": "sonic-2"},
        providers__tavus__tts={"engine": "cartesia", "external_voice_id": "x", "model": "sonic-3"},
    )
    assert [level for level, _ in voice_parity_issues(model)] == ["warning"]
    assert [level for level, _ in voice_parity_issues(persona())] == ["warning"]
    same = persona(providers__anam__voice_source={"vendor": "cartesia", "voice_id": "x"})
    assert voice_parity_issues(same) == []
    single = persona(failover={"order": ["anam"]})
    assert voice_parity_issues(single) == []


def write_persona(tmp_path: Path, p: Persona) -> Path:
    path = tmp_path / "persona.json"  # JSON is valid YAML
    path.write_text(p.model_dump_json(by_alias=True), encoding="utf-8")
    return path


def setup_args(path: Path, *, dry_run: bool = False, url: str = "https://host") -> object:
    return argparse.Namespace(
        personas=path, public_base_url=url, prefix="/persona", dry_run=dry_run, replace=True
    )


@pytest.mark.asyncio
@respx.mock
async def test_setup_refuses_fish_voice_parity_before_registering_anything(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "s")
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    p = persona(providers__anam__voice_source={"vendor": "fish", "voice_id": "x"})
    with pytest.raises(SystemExit, match="Fish"):
        await setup(setup_args(write_persona(tmp_path, p)))  # type: ignore[arg-type]
    assert len(respx.calls) == 0


@pytest.mark.asyncio
async def test_setup_prints_parity_warnings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "s")
    p = persona(providers__anam__voice_source={"vendor": "cartesia", "voice_id": "other"})
    await setup(setup_args(write_persona(tmp_path, p), dry_run=True))  # type: ignore[arg-type]
    assert "WARNING coach: voice will change on failover" in capsys.readouterr().out


@pytest.mark.asyncio
@pytest.mark.usefixtures("setup_dns")
@respx.mock
async def test_private_tavus_voice_key_is_read_server_side_and_never_printed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "s")
    monkeypatch.setenv("TAVUS_API_KEY", "tk")
    monkeypatch.setenv("MY_ELEVEN_KEY", "voice-secret")
    p = persona(
        failover={"order": ["tavus"]},
        providers__tavus__pal_id="private-pal",
        providers__tavus__tts={
            "engine": "elevenlabs",
            "external_voice_id": "x",
            "api_key_env": "MY_ELEVEN_KEY",
        },
    )
    path = write_persona(tmp_path, p)
    await setup(setup_args(path, dry_run=True))  # type: ignore[arg-type]
    assert "voice-secret" not in capsys.readouterr().out
    respx.get("https://host/persona/health").respond(json={"ok": True})
    respx.post("https://tavusapi.com/v2/pals").respond(json={"pal_id": "deployment"})
    respx.get("https://tavusapi.com/v2/pals/private-pal").respond(
        json={
            "layers": {
                "llm": {
                    "model": "ixylor-persona-brain",
                    "base_url": "https://host/persona/brain/v1",
                }
            }
        }
    )
    route = respx.patch("https://tavusapi.com/v2/pals/private-pal").mock(
        return_value=httpx.Response(200, json={"pal_id": "pal"})
    )
    await setup(setup_args(path))  # type: ignore[arg-type]
    sent = json.loads(route.calls[0].request.content)
    assert (
        next(op["value"] for op in sent if op["path"] == "/layers")["tts"]["api_key"]
        == "voice-secret"
    )
    assert "voice-secret" not in capsys.readouterr().out


@pytest.mark.asyncio
async def test_setup_fails_when_the_private_voice_key_variable_is_unset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "s")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    monkeypatch.delenv("MY_ELEVEN_KEY", raising=False)
    p = persona(
        failover={"order": ["tavus"]},
        providers__tavus__tts={
            "engine": "elevenlabs",
            "external_voice_id": "x",
            "api_key_env": "MY_ELEVEN_KEY",
        },
    )
    with pytest.raises(SystemExit, match="MY_ELEVEN_KEY"):
        await setup(setup_args(write_persona(tmp_path, p)))  # type: ignore[arg-type]


def test_private_voice_key_variable_name_is_validated() -> None:
    with pytest.raises(ValueError, match="api_key_env"):
        persona(
            providers__tavus__tts={
                "engine": "elevenlabs",
                "external_voice_id": "x",
                "api_key_env": "not a name",
            }
        )


# --- R18 (#55): provider names in one place; a third provider ----------------------------


def test_supported_providers_match_the_provider_name_type() -> None:
    assert SUPPORTED_PROVIDERS == get_args(ProviderName)


def third_provider_server() -> tuple[FastAPI, PersonaServer, Provider, Provider, Provider]:
    personas = load_personas(FIXTURES)
    order = cast(list[ProviderName], ["anam", "tavus", "synth"])
    personas[0].failover.order = order
    providers = [Provider("anam"), Provider("tavus"), Provider(cast(ProviderName, "synth"))]
    server = PersonaServer(
        personas=personas,
        brain=Recorder().brain,
        public_base_url="https://host",
        brain_secret="brain-secret",
        adapters={cast(ProviderName, p.name): p for p in providers},
        clock=Clock(),
    )
    server._stop_retry_delays = (0.0,)
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    return app, server, *providers


@pytest.mark.asyncio
async def test_create_falls_back_through_to_a_third_provider() -> None:
    app, _, a, t, _ = third_provider_server()
    a.start_errors.append(RuntimeError("down"))
    t.start_errors.append(RuntimeError("down"))
    async with http(app) as c:
        grant = await create(c)
    assert grant["provider"] == "synth" and grant["remaining"] == []


@pytest.mark.asyncio
async def test_failover_walks_the_order_to_a_third_provider() -> None:
    app, _, _, t, s = third_provider_server()
    async with http(app) as c:
        grant = await create(c)
        assert grant["remaining"] == ["tavus", "synth"]
        sid = str(grant["session_id"])
        first = await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "anam", "reason": "stall"}
        )
        assert first.json()["provider"] == "tavus" and first.json()["remaining"] == ["synth"]
        second = await c.post(
            f"/persona/sessions/{sid}/failover", json={"from_provider": "tavus", "reason": "stall"}
        )
    assert second.json()["provider"] == "synth" and second.json()["remaining"] == []
    assert t.stopped == ["c1"] and s.counter == 1


@pytest.mark.asyncio
async def test_manual_switch_can_target_a_third_provider() -> None:
    app, _, _, _, s = third_provider_server()
    async with http(app) as c:
        sid = str((await create(c))["session_id"])
        response = await switch(c, sid, "anam", "synth")
    assert response.status_code == 200 and response.json()["provider"] == "synth"
    assert s.counter == 1


# --- R19 (#56): HTTPS setup URLs, callback secret size, malformed signatures -------------


@pytest.mark.asyncio
@pytest.mark.parametrize("url", ["http://host", "http://localhost:8000", "ftp://host", "https://"])
async def test_setup_rejects_non_https_public_urls(
    url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "s")
    with pytest.raises(SystemExit, match="HTTPS"):
        await setup(setup_args(FIXTURES, dry_run=True, url=url))  # type: ignore[arg-type]


@pytest.mark.parametrize("secret", ["é" * 129, "x" * 257])
def test_tavus_callback_secret_over_256_bytes_is_rejected(secret: str) -> None:
    with pytest.raises(ValueError, match="256"):
        build(tavus_callback_secret=secret)


def test_tavus_callback_secret_of_exactly_256_bytes_is_accepted() -> None:
    build(tavus_callback_secret="é" * 128)


@pytest.mark.parametrize("signature", ["zz" * 32, "ab" * 31, "é" * 64, "AB" * 32 + " ", ""])
def test_malformed_signatures_are_rejected_without_raising(signature: str) -> None:
    assert verify_signature(b"{}", signature, "secret") is False


def test_uppercase_hex_signature_is_accepted() -> None:
    digest = hmac.new(b"secret", b"{}", hashlib.sha256).hexdigest()
    assert verify_signature(b"{}", digest.upper(), "secret") is True


@pytest.mark.asyncio
async def test_webhook_with_non_ascii_signature_bytes_is_401() -> None:
    app, _, _, _, _ = build()
    async with http(app) as c:
        response = await c.post(
            "/persona/webhooks/tavus",
            content=b"{}",
            headers=[(b"x-tavus-signature", "é".encode() * 32)],
        )
    assert response.status_code == 401


# --- R20 (#57): timing fields in JSON logs -----------------------------------------------


def test_json_formatter_keeps_safe_timing_extras_only() -> None:
    record = logging.LogRecord("ixylor_persona.brain", logging.INFO, "f", 1, "m", None, None)
    for key, value in {
        "event": "brain.completed",
        "first_token_ms": 12.5,
        "total_ms": 40.0,
        "commit_to_brain_ms": 7,
        "turn_id": "t-1",
        "text": "the user said something private",
        "reason": "has spaces so it is text",
        "api_key": "sk-secret",
    }.items():
        setattr(record, key, value)
    data = json.loads(_JsonFormatter().format(record))
    assert data["first_token_ms"] == 12.5 and data["total_ms"] == 40.0
    assert data["commit_to_brain_ms"] == 7 and data["turn_id"] == "t-1"
    assert "text" not in data and "api_key" not in data and "reason" not in data


@pytest.mark.asyncio
async def test_push_to_talk_turn_logs_commit_admission_and_completion_timing(
    caplog: pytest.LogCaptureFixture,
) -> None:
    async def silent_then_text(ctx: BrainContext) -> AsyncIterator[str]:
        yield ""
        yield "ok"

    app, server, _, _, _ = build(mode="push_to_talk", brain=cast(Brain, silent_then_text))
    with caplog.at_level(logging.INFO, logger="ixylor_persona"):
        async with http(app) as c:
            sid = str((await create(c))["session_id"])
            await c.post(
                f"/persona/sessions/{sid}/turn",
                json={"action": "commit", "turn_id": "t1", "text_sha256": ptt_text_hash("Hi")},
            )
            key = (await stored(server, sid)).attempts[-1].key
            await c.post(BRAIN, json=keyed_body(sid, key), headers=BRAIN_AUTH)
            await server._runs.wait_idle()
    reference = getattr(records(caplog, "ptt.committed")[0], "turn_id", None)
    assert reference and reference != "t1"
    assert getattr(records(caplog, "brain.admitted")[0], "turn_id", None) == reference
    admitted = records(caplog, "brain.admitted")[0]
    assert isinstance(getattr(admitted, "commit_to_brain_ms", None), float)
    completed = records(caplog, "brain.completed")[0]
    assert isinstance(getattr(completed, "first_token_ms", None), float)
    assert isinstance(getattr(completed, "total_ms", None), float)


@pytest.mark.asyncio
async def test_first_token_time_ignores_empty_chunks(caplog: pytest.LogCaptureFixture) -> None:
    async def silent(ctx: BrainContext) -> AsyncIterator[str]:
        yield ""

    app, server, _, _, _ = build(brain=cast(Brain, silent))
    with caplog.at_level(logging.INFO, logger="ixylor_persona"):
        async with http(app) as c:
            sid = str((await create(c))["session_id"])
            key = (await stored(server, sid)).attempts[-1].key
            await c.post(BRAIN, json=keyed_body(sid, key), headers=BRAIN_AUTH)
            await server._runs.wait_idle()
    assert getattr(records(caplog, "brain.completed")[0], "first_token_ms", "x") is None


# --- Edge coverage for the new helpers ---------------------------------------------------


@pytest.mark.asyncio
async def test_hook_dispatcher_close_cancels_hooks_that_outlive_the_grace_period() -> None:
    from ixylor_persona._hooks import _HookDispatcher

    hooks = _HookDispatcher(timeout=60)
    cancelled = asyncio.Event()

    async def hang() -> None:
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    hooks.dispatch("on_session_event", hang, session_id=None)
    await asyncio.sleep(0)
    await hooks.close(0.01)
    assert cancelled.is_set()
    await hooks.close(0.01)  # nothing left: returns at once


def test_json_formatter_keeps_id_lists_and_drops_unsafe_values() -> None:
    record = logging.LogRecord("ixylor_persona.server", logging.ERROR, "f", 1, "m", None, None)
    record.session_ids = [SID]
    record.hook = {"nested": "object"}
    record.error_class = ["has space"]
    data = json.loads(_JsonFormatter().format(record))
    assert data["session_ids"] == [SID] and "hook" not in data and "error_class" not in data


@pytest.mark.asyncio
@respx.mock
async def test_anam_stop_unparseable_retry_after_waits_a_short_default() -> None:
    sleeps = Sleeps()
    respx.post(STOP).mock(
        side_effect=[httpx.Response(503, headers={"Retry-After": "soon"}), httpx.Response(200)]
    )
    await anam(sleeps).stop(ANAM_ID)
    assert sleeps.calls == [1.0]


def test_private_voice_without_its_key_cannot_build_a_pal_body() -> None:
    p = persona(
        providers__tavus__tts={"engine": "elevenlabs", "external_voice_id": "x", "api_key_env": "K"}
    )
    adapter = TavusAdapter("k", "b", "cb", "https://h", env={})
    with pytest.raises(ValueError, match="K is not set"):
        adapter.pal_body(p)


def test_tavus_transcript_parsing_skips_malformed_and_foreign_entries() -> None:
    from ixylor_persona.providers.tavus import transcript_turns

    turns = transcript_turns(["junk", {"role": "system", "content": "x"}, {"role": "user"}])
    assert [(t.role, t.text, t.provider_meta) for t in turns] == [("user", "", {})]
    assert transcript_turns("not a list") == []
