"""Calls work the same whichever of several servers a request reaches."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from datetime import timedelta
from typing import Any

import httpx
import pytest
from _several import PERSONA, SECRET, Call, Deployment, Node, Redis, backends, spoken, until

from ixylor_persona import BrainContext, _relay
from ixylor_persona.models import utcnow

pytestmark = backends
Make = Callable[..., Awaitable[Deployment]]


@pytest.fixture
async def deploy(backend: str) -> AsyncIterator[Make]:
    made: list[Deployment] = []

    async def make(**options: Any) -> Deployment:
        made.append(Deployment(Redis(backend), **options))
        return made[-1]

    yield make
    for deployment in made:
        await deployment.close()


async def pair(deployment: Deployment) -> tuple[Node, Node]:
    return await deployment.add("one"), await deployment.add("two")


PTT = {**PERSONA, "input": {"mode": "push_to_talk"}}


class SlowBrain:
    """Says "part" and then waits until it may go on."""

    def __init__(self) -> None:
        self.asked: list[str] = []
        self.cancelled: list[str] = []
        self.go_on = asyncio.Event()

    async def __call__(self, ctx: BrainContext) -> AsyncIterator[str]:
        text = ctx.messages[-1]["content"]
        self.asked.append(text)
        try:
            yield f"part of {text}, "
            if not text.startswith("quick"):
                await self.go_on.wait()
            yield "rest"
        except (asyncio.CancelledError, GeneratorExit):
            self.cancelled.append(text)
            raise


async def history(node: Node, call: Call) -> list[tuple[str, str, bool]]:
    session = await node.store.get(call.sid)
    assert session is not None
    return [(t.role, t.text, t.interrupted) for t in session.history]


# Every request may reach the wrong server


async def test_every_browser_request_works_on_the_other_server(deploy: Make) -> None:
    one, two = await pair(await deploy())
    call = await one.call()
    beat = await two.post(call, "heartbeat", {"quiet_seconds": 0, "can_rejoin": True})
    assert beat.status_code == 200 and beat.json()["ok"] is True
    mode = await two.post(call, "turn", {"action": "mode", "mode": "push_to_talk"})
    assert mode.json() == {"ok": True, "mode": "push_to_talk"}
    sent = {"turns": [{"role": "user", "text": "caption", "provider": "anam"}]}
    assert (await two.post(call, "transcript", sent)).status_code == 200
    said = await two.post(call, "say", {"id": "x", "text": "Welcome", "ok": True})
    assert said.json() == {"ok": True}
    moved = await two.post(
        call, "failover", {"from_provider": "anam", "reason": "stall", "expected_attempt": 1}
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["provider"] == "tavus" and moved.json()["client_token"] == call.token
    state = await two.http.get(f"/persona/sessions/{call.sid}", headers=call.auth)
    assert state.json()["provider"] == "tavus"
    assert [t["text"] for t in state.json()["history"]] == ["caption", "Welcome"]
    end = await two.post(call, "end")
    assert end.json() == {"ok": True, "stop": "confirmed"}
    assert (await one.post(call, "heartbeat")).status_code == 410


async def test_refusals_are_the_same_on_the_other_server(deploy: Make) -> None:
    one, two = await pair(await deploy())
    call = await one.call()
    wrong = Call(call.sid, "wrong", call.grant, call.key)
    unknown = Call("ps_" + "f" * 26, call.token, call.grant, call.key)
    bad_id = Call("nonsense", call.token, call.grant, call.key)
    requests: list[tuple[Call, str, Any]] = [
        (wrong, "heartbeat", None),
        (unknown, "heartbeat", None),
        (bad_id, "heartbeat", None),
        (call, "turn", {"action": "nonsense"}),
        (call, "failover", {"from_provider": "tavus", "reason": "stall"}),
        (call, "say", {"id": "x", "text": " ", "ok": True}),
        (call, "transcript", {"turns": [{}] * 51}),
        (call, "turn", {"action": "mode", "pad": "x" * 20_000}),
    ]
    for target, action, body in requests:
        here, there = [await node.post(target, action, body) for node in (one, two)]
        assert here.status_code >= 400
        assert (there.status_code, there.json()) == (here.status_code, here.json()), action


async def test_the_applications_error_handler_sees_passed_on_errors(deploy: Make) -> None:
    from fastapi import HTTPException, Request
    from fastapi.responses import JSONResponse

    one, two = await pair(await deploy())
    call = await one.call()

    @two.app.exception_handler(HTTPException)
    async def own(request: Request, exc: HTTPException) -> JSONResponse:
        return JSONResponse({"mine": exc.detail}, exc.status_code)

    refused = await two.post(Call(call.sid, "wrong", {}, ""), "heartbeat")
    assert refused.status_code == 401 and refused.json() == {"mine": {"error": "unauthorized"}}


async def test_a_reply_streams_from_the_owner(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await pair(deployment)
    call = await one.call()
    reply = await two.ask(call, "Hello")
    assert spoken(reply) == "echo Hello"
    assert reply.headers["content-type"].startswith("text/event-stream")
    assert reply.text.endswith("data: [DONE]\n\n")
    await one.server._hooks.idle()
    # The owner's callbacks run, once and in order.
    assert deployment.turns == [
        ("one", call.sid, "user: Hello"),
        ("one", call.sid, "assistant: echo Hello"),
    ]


async def test_a_reply_that_is_not_streamed_works_too(deploy: Make) -> None:
    from ixylor_persona.marker import make_marker

    one, two = await pair(await deploy())
    call = await one.call()
    reply = await two.http.post(
        "/persona/brain/chat/completions",
        headers={"Authorization": f"Bearer {SECRET}"},
        json={
            "messages": [
                {"role": "system", "content": make_marker(call.sid, call.key)},
                {"role": "user", "content": "Hi"},
            ]
        },
    )
    assert reply.json()["choices"][0]["message"]["content"] == "echo Hi"


async def test_the_brain_secret_is_checked_first_and_never_sent(
    deploy: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    one, two = await pair(await deploy())
    call = await one.call()
    sent: list[bytes] = []
    send = two.store.send

    async def record(server: str, message: bytes) -> bool:
        sent.append(message)
        return await send(server, message)

    monkeypatch.setattr(two.store, "send", record)
    assert (await two.ask(call, "Hello", secret="wrong")).status_code == 401
    assert sent == []
    assert spoken(await two.ask(call, "Hello")) == "echo Hello"
    assert sent and not any(SECRET.encode() in message for message in sent)


@pytest.mark.parametrize("body", [b"{", b"[]", b'{"messages": 1}', b'{"messages": [1]}', b"null"])
async def test_a_broken_brain_request_is_refused_as_ever(deploy: Make, body: bytes) -> None:
    _, two = await pair(await deploy())
    reply = await two.http.post(
        "/persona/brain/v1/chat/completions",
        headers={"Authorization": f"Bearer {SECRET}", "content-type": "application/json"},
        content=body,
    )
    assert reply.status_code in (400, 404)


async def test_a_webhook_is_handled_once_whichever_server_gets_it(deploy: Make) -> None:
    deployment = await deploy(
        persona={**PERSONA, "failover": {"order": ["tavus"]}, "input": {"mode": "hands_free"}}
    )
    one, two = await pair(deployment)
    call = await one.call()
    conversation = call.grant["credentials"]["conversation_id"]
    raw = json.dumps(
        {
            "event_type": "application.transcription_ready",
            "conversation_id": conversation,
            "timestamp": "t",
            "properties": {"transcript": [{"role": "user", "content": "Hello"}]},
        }
    ).encode()
    signature = hmac.new(b"callback", raw, hashlib.sha256).hexdigest()
    answers = [
        await node.http.post(
            "/persona/webhooks/tavus", content=raw, headers={"x-tavus-signature": signature}
        )
        for node in (two, one, two)
    ]
    assert [a.status_code for a in answers] == [200] * 3, answers[0].text
    assert await history(one, call) == [("user", "Hello", False)]
    forged = await two.http.post(
        "/persona/webhooks/tavus", content=raw, headers={"x-tavus-signature": "0" * 64}
    )
    assert forged.status_code == 401


async def test_server_methods_work_for_calls_of_other_servers(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await pair(deployment)
    call = await one.call()
    assert [s.session_id for s in await two.server.list_sessions()] == [call.sid]
    await one.post(call, "heartbeat", {"quiet_seconds": 0})
    assert await two.server.say(call.sid, "Two minutes left.") is True
    beat = await two.post(call, "heartbeat", {"quiet_seconds": 0})
    assert [line["text"] for line in beat.json()["say"]] == ["Two minutes left."]
    with pytest.raises(ValueError, match="text"):
        await two.server.say(call.sid, " ")
    assert await two.server.end_session(call.sid, reason="blocked") == "confirmed"
    assert await two.server.end_session("ps_" + "f" * 26) is None
    await one.server._hooks.idle()
    ended = [(name, event.reason) for name, _, event in deployment.events if event == "ended"]
    assert ended == [("one", "blocked")]


# Turns


async def test_speaking_again_interrupts_a_reply_on_another_server(deploy: Make) -> None:
    brain = SlowBrain()
    one, two = await pair(await deploy(brain=brain))
    call = await one.call()
    first = asyncio.create_task(one.ask(call, "long story"))
    await until(lambda: brain.asked == ["long story"])
    second = await two.ask(call, "quick question")
    assert spoken(second) == "part of quick question, rest"
    assert spoken(await first) == "part of long story, "
    assert brain.cancelled == ["long story"]
    assert await history(two, call) == [
        ("user", "long story", False),
        ("assistant", "part of long story, ", True),
        ("user", "quick question", False),
        ("assistant", "part of quick question, rest", False),
    ]


async def test_a_repeated_request_joins_the_running_reply(deploy: Make) -> None:
    brain = SlowBrain()
    deployment = await deploy(brain=brain)
    one, two = await pair(deployment)
    three = await deployment.add("three")
    call = await one.call()
    asks = [asyncio.create_task(node.ask(call, "story")) for node in (two, three, one)]
    await until(lambda: bool(brain.asked))
    await asyncio.sleep(0.2)
    brain.go_on.set()
    assert {spoken(await ask) for ask in asks} == {"part of story, rest"}
    assert brain.asked == ["story"]


async def test_push_to_talk_across_servers(deploy: Make) -> None:
    brain = SlowBrain()
    deployment = await deploy(persona=PTT, brain=brain)
    one, two = await pair(deployment)
    call = await one.call()
    assert spoken(await two.ask(call, "not released yet")) == ""
    assert (await two.commit(call, "t1", "quick one")).json()["mode"] == "push_to_talk"
    assert spoken(await one.ask(call, "quick one")) == "part of quick one, rest"
    assert (await one.commit(call, "t2", "And then?")).status_code == 200
    # Anam asks more than once for one answer and speaks only the last.
    first = asyncio.create_task(two.ask(call, "And then?"))
    await until(lambda: brain.asked[-1] == "And then?")
    second = asyncio.create_task(one.ask(call, "then?"))
    await asyncio.sleep(0.1)
    brain.go_on.set()
    assert spoken(await first) == spoken(await second) == "part of And then?, rest"
    assert spoken(await two.ask(call, "And then?")) == "part of And then?, rest"
    assert brain.asked == ["quick one", "And then?"]
    assert len(await history(one, call)) == 4


async def test_a_new_hold_on_another_server_retires_the_old_turn(deploy: Make) -> None:
    one, two = await pair(await deploy(persona=PTT))
    call = await one.call()
    await one.commit(call, "t1", "First")
    held = await two.post(call, "turn", {"action": "hold", "turn_id": "t2", "seq": 2})
    assert held.status_code == 200
    assert spoken(await two.ask(call, "First")) == ""  # the user is speaking again
    await one.commit(call, "t2", "Second")
    assert spoken(await two.ask(call, "Second")) == "echo Second"


async def test_a_withdrawn_turn_is_not_answered(deploy: Make) -> None:
    one, two = await pair(await deploy(persona=PTT))
    call = await one.call()
    await one.commit(call, "t1", "Never mind")
    await two.post(call, "turn", {"action": "cancel", "turn_id": "t1"})
    assert spoken(await one.ask(call, "Never mind")) == ""


async def test_a_provider_that_hangs_up_stops_the_reply(deploy: Make) -> None:
    brain = SlowBrain()
    one, two = await pair(await deploy(brain=brain))
    call = await one.call()
    ask = asyncio.create_task(two.ask(call, "story"))
    await until(lambda: bool(brain.asked))
    await asyncio.sleep(0.1)
    ask.cancel()
    await until(lambda: brain.cancelled == ["story"])
    await until(lambda: not one.server._runs.answering(call.sid))
    assert (await history(one, call))[-1] == ("assistant", "part of story, ", True)


async def test_ending_on_another_server_cuts_the_reply_off(deploy: Make) -> None:
    brain = SlowBrain()
    deployment = await deploy(brain=brain)
    one, two = await pair(deployment)
    call = await one.call()
    ask = asyncio.create_task(one.ask(call, "story"))
    await until(lambda: bool(brain.asked))
    assert (await two.post(call, "end")).json()["stop"] == "confirmed"
    assert spoken(await ask) == "part of story, "
    assert len(deployment.adapters["anam"].stopped) == 1


async def test_a_slow_answer_is_waited_for(deploy: Make, monkeypatch: pytest.MonkeyPatch) -> None:
    for name, value in (("_SILENCE_SECONDS", 0.5), ("_BUSY_SECONDS", 0.1)):
        monkeypatch.setattr(_relay, name, value)
    one, two = await pair(await deploy())
    call = await one.call()
    slow = one.server._adapters["anam"].stop

    async def stop(identifier: str) -> None:
        await asyncio.sleep(1.2)
        await slow(identifier)

    monkeypatch.setattr(one.server._adapters["anam"], "stop", stop)
    assert (await two.post(call, "end")).json()["stop"] == "confirmed"


# Limits


async def test_the_call_limit_spans_all_servers(deploy: Make) -> None:
    one, two = await pair(await deploy(options={"max_concurrent_sessions": 3}))
    answers = await asyncio.gather(*(node.start() for node in (one, two) for _ in range(5)))
    assert sorted(a.status_code for a in answers) == [200] * 3 + [429] * 7
    call = next(a.json() for a in answers if a.status_code == 200)
    refused = next(a for a in answers if a.status_code == 429)
    assert refused.json()["error"] == "budget_exceeded"
    assert await two.server.end_session(call["session_id"]) == "confirmed"
    assert (await one.start()).status_code == 200
    assert (await two.start()).status_code == 429


async def test_the_user_limit_spans_all_servers(deploy: Make) -> None:
    async def authorize(request: Any) -> dict[str, str]:
        return {"user_id": request.headers["x-user"]}

    options = {"authorize": authorize, "max_sessions_per_user": 1}
    one, two = await pair(await deploy(options=options))

    async def start(node: Node, user: str) -> httpx.Response:
        return await node.http.post(
            "/persona/sessions", json={"persona": "coach"}, headers={"x-user": user}
        )

    answers = await asyncio.gather(*(start(node, "a") for node in (one, two, one, two)))
    assert sorted(a.status_code for a in answers) == [200, 429, 429, 429]
    assert (await start(two, "b")).status_code == 200


async def test_failover_needs_a_place_in_the_shared_limit(deploy: Make) -> None:
    deployment = await deploy(options={"max_concurrent_sessions": 1})
    one, two = await pair(deployment)
    call = await one.call()

    async def refuse(identifier: str) -> None:
        raise httpx.ConnectError("down")

    deployment.adapters["anam"].stop = refuse  # type: ignore[method-assign]
    moved = await two.post(call, "failover", {"from_provider": "anam", "reason": "stall"})
    assert moved.status_code == 429  # the old attempt may still cost money
    session = await two.store.get(call.sid)
    assert session is not None and len(session.attempts) == 1


# Sweeps


async def test_each_server_sweeps_its_own_calls(deploy: Make) -> None:
    now = [utcnow()]
    deployment = await deploy(clock=lambda: now[0])
    one, two = await pair(deployment)
    first, second = await one.call(), await two.call()
    now[0] += timedelta(seconds=40)
    await two.post(second, "heartbeat")
    await two.server.sweep()
    still = await two.store.get(first.sid)
    assert still is not None and still.status == "active"  # not its business
    await one.server.sweep()
    gone = await two.store.get(first.sid)
    kept = await two.store.get(second.sid)
    assert gone is not None and gone.status == "ended"
    assert kept is not None and kept.status == "active"
    await one.server._hooks.idle()
    assert next(e for e in deployment.events if e[2] == "ended")[:2] == ("one", first.sid)


async def test_a_stray_provider_call_is_stopped_once(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await pair(deployment)
    adapter = deployment.adapters["anam"]
    adapter.started["stray"] = "ps_" + "a" * 26
    adapter.keys["stray"] = "b" * 12
    adapter.created_at["stray"] = utcnow() - timedelta(hours=3)
    await asyncio.gather(one.server._sweep_orphans(), two.server._sweep_orphans())
    await asyncio.gather(one.server._hooks.idle(), two.server._hooks.idle())
    assert adapter.stopped == {"stray"}
    assert [event for _, _, event in deployment.events] == ["orphan_ended"]


# Servers that go away


async def test_calls_of_a_crashed_server_go_on_with_another(
    deploy: Make, caplog: pytest.LogCaptureFixture
) -> None:
    deployment = await deploy()
    one, two = await pair(deployment)
    call = await one.call()
    assert spoken(await one.ask(call, "Hello")) == "echo Hello"
    await deployment.crash(one)
    beat = await two.post(call, "heartbeat", {"quiet_seconds": 0})
    assert beat.status_code == 200, beat.text
    assert "cluster.call_taken_over" in caplog.text
    assert spoken(await two.ask(call, "Still there?")) == "echo Still there?"
    assert [text for _, text, _ in await history(two, call)][:2] == ["Hello", "echo Hello"]
    assert (await two.post(call, "end")).json()["stop"] == "confirmed"


async def test_a_crashed_server_leaves_no_call_running(deploy: Make) -> None:
    now = [utcnow()]
    deployment = await deploy(clock=lambda: now[0])
    one, two = await pair(deployment)
    call = await one.call()
    await deployment.crash(one)
    now[0] += timedelta(seconds=40)  # its browser is gone too
    await two.server.sweep()
    session = await two.store.get(call.sid)
    assert session is not None and session.status == "ended"
    assert len(deployment.adapters["anam"].stopped) == 1
    assert await two.store.list_active() == []


async def test_a_server_that_nobody_hears_is_replaced_before_its_name_expires(
    deploy: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(_relay, "_RETRY_SECONDS", 0.01)
    one, two = await pair(await deploy())
    call = await one.call()
    for task in one.store._tasks:
        task.cancel()  # its process died a moment ago: no connection, but the name is fresh
    await asyncio.gather(*one.store._tasks, return_exceptions=True)
    await one.miss_a_renewal()
    assert (await two.post(call, "heartbeat")).status_code == 200
    assert await two.store.own(call.sid)


async def test_a_paused_server_that_lost_its_call_cannot_change_it(deploy: Make) -> None:
    brain = SlowBrain()
    one, two = await pair(await deploy(brain=brain))
    call = await one.call()
    ask = asyncio.create_task(one.ask(call, "story"))
    await until(lambda: bool(brain.asked))
    await one.miss_a_renewal()
    place = await two.store.place(call.sid, gone=one.store.server_id)
    assert place.where == "taken" and two.server._relay is not None
    await two.server._relay.announce(call.sid, place.server)
    assert spoken(await ask) == "part of story, "  # its reply was cut off
    assert brain.cancelled == ["story"]
    assert await history(two, call) == [("user", "story", False)]
    assert (await one.post(call, "heartbeat")).status_code == 200  # now passed on
    assert await two.store.own(call.sid)


async def test_an_owner_lost_in_mid_reply_ends_the_stream(
    deploy: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(_relay, "_SILENCE_SECONDS", 0.3)
    brain = SlowBrain()
    deployment = await deploy(brain=brain)
    one, two = await pair(deployment)
    call = await one.call()
    ask = asyncio.create_task(two.ask(call, "story"))
    await until(lambda: bool(brain.asked))
    await asyncio.sleep(0.1)
    await deployment.crash(one)
    assert spoken(await ask) == "part of story, "
    assert spoken(await two.ask(call, "quick again")) == "part of quick again, rest"


async def test_an_owner_that_does_not_answer_gives_503(
    deploy: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("_ACCEPT_SECONDS", "_RETRY_SECONDS"):
        monkeypatch.setattr(_relay, name, 0.05)
    monkeypatch.setattr(_relay, "_FIND_SECONDS", 0.3)
    one, two = await pair(await deploy())
    call = await one.call()
    assert one.server._relay is not None
    monkeypatch.setattr(one.server._relay, "_serve", lambda *_: asyncio.sleep(0))
    beat = await two.post(call, "heartbeat")
    assert beat.status_code == 503
    assert beat.json()["detail"] == {"error": "server_error"}
    with pytest.raises(RuntimeError, match="does not answer"):
        await two.server.say(call.sid, "Hello")
    assert two.server._relay is not None and two.server._relay._answers == {}


async def test_a_lost_acceptance_does_not_run_a_request_twice(
    deploy: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(_relay, "_ACCEPT_SECONDS", 0.1)
    one, two = await pair(await deploy())
    call = await one.call()
    send, dropped = one.store.send, []

    async def lossy(server: str, message: bytes) -> bool:
        if b'"accepted"' in message and not dropped:
            dropped.append(message)
            await asyncio.sleep(0.2)
            return True
        return await send(server, message)

    monkeypatch.setattr(one.store, "send", lossy)
    sent = {"turns": [{"role": "user", "text": "once", "provider": "anam"}]}
    assert (await two.post(call, "transcript", sent)).status_code == 200
    assert dropped and await history(two, call) == [("user", "once", False)]


# Restarts


async def test_a_restart_hands_calls_to_the_other_server(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await pair(deployment)
    call = await one.call()
    await deployment.stop("one")
    session = await two.store.get(call.sid)
    assert session is not None and session.status == "active"
    assert deployment.adapters["anam"].stopped == set()
    assert (await two.post(call, "heartbeat")).status_code == 200
    assert spoken(await two.ask(call, "Hello")) == "echo Hello"
    assert not [event for _, _, event in deployment.events if event == "ended"]


async def test_the_last_server_ends_its_calls(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await pair(deployment)
    calls = [await one.call(), await two.call()]
    await deployment.stop("one")
    await deployment.stop("two")
    store = deployment.redis.store()
    assert len(deployment.adapters["anam"].stopped) == 2
    for call in calls:
        session = await store.get(call.sid)
        assert session is not None and session.end_reason == "shutdown"


async def test_all_servers_stopping_together_leave_no_call(deploy: Make) -> None:
    deployment = await deploy()
    nodes = [await deployment.add(name) for name in ("one", "two", "three")]
    for node in nodes:
        for _ in range(2):
            await node.call()
    await asyncio.gather(*(deployment.stop(node.name) for node in nodes))
    assert len(deployment.adapters["anam"].stopped) == 6
    assert await deployment.redis.store().list_active() == []


async def test_a_reply_during_a_restart_is_stored_before_the_call_moves(deploy: Make) -> None:
    brain = SlowBrain()
    deployment = await deploy(brain=brain)
    one, two = await pair(deployment)
    call = await one.call()
    ask = asyncio.create_task(one.ask(call, "story"))
    await until(lambda: bool(brain.asked))
    await deployment.stop("one")
    assert spoken(await ask) == "part of story, "
    assert await history(two, call) == [
        ("user", "story", False),
        ("assistant", "part of story, ", True),
    ]
    assert spoken(await two.ask(call, "quick one")) == "part of quick one, rest"


async def test_a_server_can_start_again(deploy: Make) -> None:
    deployment = await deploy()
    one = await deployment.add("one")
    call = await one.call()
    await deployment.stop("one")
    again = await deployment.add("again")
    assert (await again.post(call, "heartbeat")).status_code == 410
    fresh = await again.call()
    assert spoken(await again.ask(fresh, "Hi")) == "echo Hi"


# Redis trouble


async def test_without_redis_the_server_does_not_start(backend: str) -> None:
    if backend != "fake":
        pytest.skip("only the fake can be cut off")
    redis = Redis("fake")
    redis.cut(True)
    deployment = Deployment(redis)
    with pytest.raises(Exception, match=r"."):
        await deployment.add("one")


async def test_a_redis_outage_refuses_new_calls_and_keeps_running_ones(
    backend: str, caplog: pytest.LogCaptureFixture
) -> None:
    if backend != "fake":
        pytest.skip("only the fake can be cut off")
    now = [utcnow()]
    deployment = Deployment(Redis("fake"), clock=lambda: now[0])
    one, two = await pair(deployment)
    call = await one.call()
    deployment.redis.cut(True)
    refused = await one.start()
    assert refused.status_code == 503
    assert refused.json()["error"] == "session_store_unavailable"
    assert (await two.post(call, "heartbeat")).status_code == 503
    now[0] += timedelta(seconds=60)
    with pytest.raises(Exception, match=r"."):
        await one.server._sweep_heartbeats()
    deployment.redis.cut(False)
    await one.server._sweep_heartbeats()  # comes before the browser's next heartbeat
    assert (await one.post(call, "heartbeat")).status_code == 200
    now[0] += timedelta(seconds=31)
    await one.server._sweep_heartbeats()
    session = await one.store.get(call.sid)
    assert session is not None and session.status == "ended"  # silence counts again
    await deployment.close()


async def test_a_lost_channel_is_opened_again(deploy: Make, backend: str) -> None:
    one, two = await pair(await deploy())
    call = await one.call()
    client = one.store._redis
    channel = f"{one.store._prefix}to:{one.store.server_id}"
    if backend == "real":
        await client.execute_command("CLIENT", "KILL", "TYPE", "pubsub")
    else:
        failing = [True]
        pubsub = client.pubsub

        def broken(**options: Any) -> Any:
            if failing.pop() if failing else False:
                raise ConnectionError("lost")
            return pubsub(**options)

        client.pubsub = broken
        listener = next(t for t in one.store._tasks if "_listen" in repr(t))
        listener.cancel()
        await asyncio.gather(listener, return_exceptions=True)
        assert one.server._relay is not None
        one.store._tasks.add(
            asyncio.create_task(one.store._listen(one.server._relay.receive, asyncio.Event()))
        )

    async def listening() -> bool:
        return bool((await client.pubsub_numsub(channel))[0][1])

    await until(lambda: listening())
    assert (await two.post(call, "heartbeat")).status_code == 200
