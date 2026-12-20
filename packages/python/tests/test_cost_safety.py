"""Cost caps, heartbeat cleanup, orphan recovery, and panic commands."""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest
import respx
from fastapi import FastAPI
from pydantic import ValidationError
from test_server import client, create

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona.cli import kill_all, main, status
from ixylor_persona.config import Persona, load_personas
from ixylor_persona.models import Session
from ixylor_persona.providers.tavus import TavusAdapter
from ixylor_persona.testing import FakeProviderAdapter

FIXTURES = Path(__file__).parent / "personas"


class Clock:
    """Mutable wall clock for watchdog tests."""

    def __init__(self) -> None:
        self.now = datetime.now(UTC)

    def __call__(self) -> datetime:
        return self.now


def server_fixture(
    clock: Clock | None = None, **kwargs: object
) -> tuple[FastAPI, PersonaServer, FakeProviderAdapter, list[tuple[str | None, str]]]:
    """Build a cost-safe local server with fake adapters."""
    events: list[tuple[str | None, str]] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        yield "ok"

    async def on_event(sid: str | None, event: str) -> None:
        events.append((sid, event))

    tavus = FakeProviderAdapter("tavus")
    server = PersonaServer(
        personas=FIXTURES,
        brain=brain,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={"anam": FakeProviderAdapter("anam"), "tavus": tavus},
        on_session_event=on_event,
        clock=clock or Clock(),
        **kwargs,
    )
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    return app, server, tavus, events


@pytest.mark.parametrize("keep_short_persona", [False, True])
async def test_orphan_sweep_respects_live_persona_cap_after_removal(
    keep_short_persona: bool,
) -> None:
    clock = Clock()
    app, server, tavus, _ = server_fixture(clock)
    persona = server.personas["coach"].model_copy(update={"max_session_seconds": 3000})
    server.set_persona(persona)
    if keep_short_persona:
        server.set_persona(persona.model_copy(update={"name": "short", "max_session_seconds": 30}))
    async with client(app) as http:
        await create(http)
    assert server.remove_persona("coach")
    tavus.started["younger"] = "ps_" + "a" * 26
    tavus.created_at["younger"] = clock.now - timedelta(
        seconds=3100 if keep_short_persona else 3700
    )
    tavus.started["older"] = "ps_" + "b" * 26
    tavus.created_at["older"] = clock.now - timedelta(seconds=3800)
    try:
        await server._sweep_orphans()
        assert "younger" not in tavus.stopped
        assert "older" in tavus.stopped
    finally:
        await server._shutdown()


async def test_orphan_sweep_uses_maximum_cap_when_persona_loader_is_set() -> None:
    """Loaded personas may not be registered here yet, so their cap is unknown."""
    clock = Clock()
    _app, server, tavus, _ = server_fixture(clock)
    server._persona_loader = _no_persona
    tavus.started["younger"] = "ps_" + "a" * 26
    tavus.created_at["younger"] = clock.now - timedelta(seconds=3700)
    tavus.started["older"] = "ps_" + "b" * 26
    tavus.created_at["older"] = clock.now - timedelta(seconds=3800)
    try:
        await server._sweep_orphans()
        assert "younger" not in tavus.stopped
        assert "older" in tavus.stopped
    finally:
        await server._shutdown()


async def _no_persona(name: str) -> None:
    return None


def test_persona_session_cap_defaults_and_limit() -> None:
    data = load_personas(FIXTURES)[0].model_dump()
    data.pop("max_session_seconds")
    assert Persona.model_validate(data).max_session_seconds == 900
    data["max_session_seconds"] = 3601
    with pytest.raises(ValidationError, match="max_session_seconds"):
        Persona.model_validate(data)


def test_anam_silence_cap_rejects_under_30() -> None:
    data = load_personas(FIXTURES)[0].model_dump()
    data["providers"]["anam"]["voice_detection"] = {  # type: ignore[index]
        "silence_before_session_end_seconds": 29
    }
    with pytest.raises(ValidationError, match="silence_before_session_end_seconds"):
        Persona.model_validate(data)


def test_tavus_request_has_cost_caps() -> None:
    persona = load_personas(FIXTURES)[0]
    session = Session("ps_" + "a" * 26, persona, "tavus")
    body = TavusAdapter("key", "secret", "callback", "https://host").conversation_body(
        session, persona, "pal"
    )
    assert body["properties"] == {
        "max_call_duration": 900,
        "participant_left_timeout": 0,
        "participant_absent_timeout": 60,
    }


@pytest.mark.asyncio
async def test_heartbeat_route_updates_timestamp() -> None:
    clock = Clock()
    app, server, _, _ = server_fixture(clock)
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        clock.now += timedelta(seconds=10)
        result = await c.post(f"/persona/sessions/{sid}/heartbeat")
    session = await server.store.get(sid)
    assert result.status_code == 200
    assert session and session.last_heartbeat_at == clock.now


@pytest.mark.asyncio
async def test_heartbeat_unknown_returns_404() -> None:
    app, _, _, _ = server_fixture()
    async with client(app) as c:
        result = await c.post("/persona/sessions/missing/heartbeat")
    assert result.status_code == 404


@pytest.mark.asyncio
async def test_heartbeat_ended_returns_410() -> None:
    app, _, _, _ = server_fixture()
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        await c.post(f"/persona/sessions/{sid}/end")
        result = await c.post(f"/persona/sessions/{sid}/heartbeat")
    assert result.status_code == 410


@pytest.mark.asyncio
async def test_watchdog_ends_session_after_lost_heartbeat() -> None:
    clock = Clock()
    app, server, _, events = server_fixture(clock)
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        clock.now += timedelta(seconds=31)
        await server.sweep()
    session = await server.store.get(sid)
    assert session and session.status == "ended"
    assert session.attempts[0].end_reason == "heartbeat_lost"
    assert (sid, "ended") in events
    # The provider-side effect: the billable session was actually stopped.
    anam = server._adapters["anam"]
    assert isinstance(anam, FakeProviderAdapter)
    assert anam.stopped == {session.attempts[0].provider_session_id}
    assert session.attempts[0].stop_state == "confirmed" and not session.needs_cleanup


@pytest.mark.asyncio
async def test_heartbeat_prevents_watchdog_stop() -> None:
    clock = Clock()
    app, server, _, _ = server_fixture(clock)
    async with client(app) as c:
        sid = (await create(c))["session_id"]
        clock.now += timedelta(seconds=20)
        await c.post(f"/persona/sessions/{sid}/heartbeat")
        clock.now += timedelta(seconds=20)
        await server.sweep()
        session = await server.store.get(sid)
        assert session and session.status == "active"


@pytest.mark.asyncio
async def test_stale_untracked_owned_session_is_ended() -> None:
    clock = Clock()
    _, server, tavus, events = server_fixture(clock)
    tavus.started["orphan"] = "ps_" + "a" * 26
    tavus.created_at["orphan"] = clock.now - timedelta(seconds=3721)
    await server.sweep()
    assert "orphan" in tavus.stopped
    assert (None, "orphan_ended") in events


@pytest.mark.asyncio
@pytest.mark.parametrize("age", [3599, 3720])
async def test_session_on_shared_keys_can_outlive_this_deployments_persona_cap(
    age: int,
    caplog: pytest.LogCaptureFixture,
) -> None:
    clock = Clock()
    _, server, tavus, events = server_fixture(clock)
    tavus.started["other-instance"] = "ps_" + "b" * 26
    tavus.created_at["other-instance"] = clock.now - timedelta(seconds=age)
    with caplog.at_level("INFO"):
        await server.sweep()
    assert tavus.stopped == set()
    assert events == []
    assert any(
        getattr(record, "event", None) == "sweeper.untracked_session" for record in caplog.records
    )


@pytest.mark.asyncio
async def test_untracked_session_without_created_time_is_left_running() -> None:
    _, server, tavus, _ = server_fixture()
    tavus.started["unknown-age"] = "ps_" + "c" * 26
    await server.sweep()
    assert tavus.stopped == set()


@pytest.mark.asyncio
async def test_tracked_session_is_not_swept() -> None:
    clock = Clock()
    app, server, _, _ = server_fixture(clock)
    async with client(app) as http:
        grant = await create(http)
        session = await server.store.get(str(grant["session_id"]))
        assert session is not None
        fake = server._adapters[session.provider]
        assert isinstance(fake, FakeProviderAdapter)
        identifier = next(iter(fake.started))
        fake.created_at[identifier] = clock.now - timedelta(hours=1)
        await server._sweep_orphans()
        assert identifier not in fake.stopped


@pytest.mark.asyncio
async def test_budget_rejects_fourth_active_session() -> None:
    app, _, _, _ = server_fixture()
    async with client(app) as c:
        for _ in range(3):
            await create(c)
        result = await c.post("/persona/sessions", json={"persona": "coach"})
    assert result.status_code == 429
    assert result.json()["error"] == "budget_exceeded"


@pytest.mark.asyncio
async def test_lifespan_starts_and_stops_watchdog_tasks() -> None:
    app, server, _, _ = server_fixture()
    async with server.lifespan(app):
        assert len(server._loop_tasks) == 2
        assert all(not task.done() for task in server._loop_tasks)
    assert not server._loop_tasks


def test_dev_mode_adds_tavus_test_mode(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level("WARNING"):
        adapter = TavusAdapter("key", "secret", "callback", "https://host", dev_mode=True)
        persona = load_personas(FIXTURES)[0]
        session = Session("ps_" + "a" * 26, persona, "tavus")
        body = adapter.conversation_body(session, persona, "pal")
    assert body["test_mode"] is True


def _tavus_conv(identifier: str, sid: str, *, context: str | None = None) -> dict[str, object]:
    return {
        "conversation_id": identifier,
        "conversation_name": sid,
        "conversational_context": f"You are a voice avatar. [[psdk:{sid}]]"
        if context is None
        else context,
        "status": "active",
        "created_at": "2026-12-19T10:00:00.000000Z",
    }


def _anam_session(identifier: str, sid: str | None, label: str) -> dict[str, object]:
    prompt = f"You are a voice avatar. [[psdk:{sid}]]" if sid else "Another app's prompt"
    return {
        "id": identifier,
        "clientLabel": label,
        "personaConfig": {"systemPrompt": prompt},
        "endTime": None,
        "createdAt": datetime.now(UTC).isoformat(),
    }


OURS_T = "ps_" + "1" * 26
OURS_A = "ps_" + "2" * 26


def _mock_accounts() -> tuple[respx.Route, respx.Route, respx.Route, respx.Route]:
    """Shared accounts: each provider has one SDK session and foreign ones."""
    respx.get("https://tavusapi.com/v2/conversations").mock(
        return_value=httpx.Response(
            200,
            json={
                "data": [
                    _tavus_conv("c1", OURS_T),
                    _tavus_conv("c2", "other-app-call"),
                    _tavus_conv("c3", OURS_T.replace("1", "3"), context="no marker"),
                ],
                "total_count": 3,
            },
        )
    )
    respx.get("https://api.anam.ai/v1/sessions/concurrency").mock(
        return_value=httpx.Response(200, json={"active": 5})
    )
    respx.get("https://api.anam.ai/v1/sessions").mock(
        return_value=httpx.Response(
            200,
            json={
                "data": [
                    _anam_session("a1", OURS_A, "ixylor-persona"),
                    _anam_session("a2", None, "imeld-conversation-sdk"),
                    _anam_session("a3", OURS_A, "imeld-conversation-sdk"),
                ],
                "meta": {"next": None},
            },
        )
    )
    ours_t = respx.post("https://tavusapi.com/v2/conversations/c1/end").mock(
        return_value=httpx.Response(200)
    )
    ours_a = respx.post("https://api.anam.ai/v1/sessions/a1/stop").mock(
        return_value=httpx.Response(200)
    )
    foreign_t = respx.post(url__regex=r"https://tavusapi\.com/v2/conversations/c[23]/end").mock(
        return_value=httpx.Response(200)
    )
    foreign_a = respx.post(url__regex=r"https://api\.anam\.ai/v1/sessions/a[23]/stop").mock(
        return_value=httpx.Response(200)
    )
    return ours_t, ours_a, foreign_t, foreign_a


@pytest.mark.asyncio
async def test_status_counts_only_sdk_sessions(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    with respx.mock:
        _mock_accounts()
        result = await status()
    out = capsys.readouterr().out
    assert result == 0
    assert "Ours - Anam active: 1; Tavus active: 1" in out
    assert "Anam account-wide active (all apps): 5" in out


@pytest.mark.asyncio
async def test_kill_all_without_yes_lists_and_stops_nothing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    with respx.mock:
        routes = _mock_accounts()
        code = await kill_all(isatty=lambda: False, input_fn=_unexpected_prompt)
    assert code == 1
    assert all(route.call_count == 0 for route in routes)
    output = capsys.readouterr()
    assert "SDK sessions open: 2" in output.out
    assert output.err == (
        "DEPRECATED: 'kill-all' without --yes only lists sessions; use 'ixylor-persona list'. "
        "In the next release it will require --yes when not run interactively.\n"
    )


def _unexpected_prompt(prompt: str) -> str:
    pytest.fail(f"Unexpected prompt: {prompt}")


@pytest.mark.parametrize("incomplete", [False, True])
def test_list_command_prints_only_owned_sessions(
    incomplete: bool, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    with respx.mock:
        routes = _mock_accounts()
        if incomplete:
            respx.get("https://api.anam.ai/v1/sessions").mock(return_value=httpx.Response(500))
        with pytest.raises(SystemExit) as exited:
            main(["list"])
    assert exited.value.code == (2 if incomplete else 0)
    assert all(route.call_count == 0 for route in routes)
    output = capsys.readouterr()
    assert f"  tavus c1 ({OURS_T})" in output.out
    assert ("  anam a1 " in output.out) == (not incomplete)
    assert f"SDK sessions open: {1 if incomplete else 2}" in output.out
    assert ("INCOMPLETE" in output.out) == incomplete
    assert "--yes" not in output.out
    assert not output.err


@pytest.mark.parametrize("answer", ["y", "YES", "n", "", None])
async def test_kill_all_terminal_confirmation(
    answer: str | None, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")

    def respond(prompt: str) -> str:
        assert "SDK sessions open: 2" in capsys.readouterr().out
        assert prompt == "End 2 session(s)? [y/N] "
        if answer is None:
            raise EOFError
        return answer

    with respx.mock:
        ours_t, ours_a, foreign_t, foreign_a = _mock_accounts()
        code = await kill_all(isatty=lambda: True, input_fn=respond)
    accepted = answer in {"y", "YES"}
    assert code == (0 if accepted else 1)
    assert ours_t.call_count == ours_a.call_count == int(accepted)
    assert foreign_t.call_count == foreign_a.call_count == 0
    assert capsys.readouterr().out.strip() == ("Ended: 2; failed: 0" if accepted else "Aborted.")


@pytest.mark.parametrize("incomplete", [False, True])
async def test_kill_all_terminal_does_not_prompt_when_listing_is_empty(
    incomplete: bool, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("ANAM_API_KEY", raising=False)
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    with respx.mock:
        respx.get("https://tavusapi.com/v2/conversations").mock(
            return_value=httpx.Response(
                500 if incomplete else 200, json={"data": [], "total_count": 0}
            )
        )
        code = await kill_all(isatty=lambda: True, input_fn=_unexpected_prompt)
    assert code == (2 if incomplete else 0)
    output = capsys.readouterr()
    assert "SDK sessions open: 0" in output.out
    assert ("INCOMPLETE" in output.out) == incomplete
    assert not output.err


@pytest.mark.asyncio
async def test_kill_all_stops_only_sdk_sessions_on_shared_accounts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    with respx.mock:
        ours_t, ours_a, foreign_t, foreign_a = _mock_accounts()
        code = await kill_all(True, isatty=lambda: True, input_fn=_unexpected_prompt)
    assert code == 0
    assert ours_t.call_count == 1 and ours_a.call_count == 1
    assert foreign_t.call_count == 0 and foreign_a.call_count == 0


@pytest.mark.asyncio
async def test_kill_all_reports_failed_stop_with_exit_2(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    with respx.mock:
        respx.get("https://tavusapi.com/v2/conversations").mock(
            return_value=httpx.Response(
                200, json={"data": [_tavus_conv("c1", OURS_T)], "total_count": 1}
            )
        )
        respx.post("https://tavusapi.com/v2/conversations/c1/end").mock(
            return_value=httpx.Response(500)
        )
        code = await kill_all(True)
    assert code == 2
