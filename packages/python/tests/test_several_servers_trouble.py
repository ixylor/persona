"""Several servers when something breaks: no call goes on unwatched, and none ends for nothing."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from datetime import date, datetime, timedelta
from typing import Any

import httpx
import pytest
from _several import PERSONA, REAL_REDIS, SECRET, Call, Deployment, Node, Redis, backends, spoken
from fastapi import Depends, FastAPI, HTTPException, Response
from redis.exceptions import ConnectionError as RedisConnectionError

from ixylor_persona import BrainContext, _relay
from ixylor_persona import redis as store_module
from ixylor_persona.marker import make_marker
from ixylor_persona.models import utcnow
from ixylor_persona.redis import RedisStore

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


async def user(_: Any) -> dict[str, str]:
    return {"user_id": "u"}


ONE_CALL = {"authorize": user, "max_sessions_per_user": 1}


class Clock:
    def __init__(self) -> None:
        self.now = utcnow()

    def __call__(self) -> datetime:
        return self.now


def stopped(deployment: Deployment) -> set[str]:
    return deployment.adapters["anam"].stopped | deployment.adapters["tavus"].stopped


# A Redis answer that never arrives


@pytest.mark.parametrize("error", [RedisConnectionError, asyncio.CancelledError])
async def test_an_admission_without_an_answer_frees_its_place(
    deploy: Make, error: type[BaseException]
) -> None:
    deployment = await deploy(options=ONE_CALL)
    one = await deployment.add("one")
    run, lost = one.store._run, []

    async def lossy(script: str, *args: object) -> Any:
        answer = await run(script, *args)
        if script is store_module._SAVE and not lost:
            lost.append(1)
            raise error("answer lost")
        return answer

    one.store._run = lossy  # type: ignore[method-assign]
    if error is RedisConnectionError:
        assert (await one.start()).status_code == 503
    else:
        with pytest.raises(asyncio.CancelledError):
            await one.server._create_session(
                one.server.personas["coach"].model_copy(deep=True),
                {},
                {"user_id": "u"},
                None,
                "ids",
            )
    assert (await one.start()).status_code == 200


async def test_an_admission_that_is_sent_twice_does_not_refuse_itself(deploy: Make) -> None:
    deployment = await deploy(options={**ONE_CALL, "max_concurrent_sessions": 1})
    one = await deployment.add("one")
    run = one.store._run

    async def twice(script: str, *args: object) -> Any:
        await run(script, *args)
        return await run(script, *args)

    one.store._run = twice  # type: ignore[method-assign]
    assert (await one.start()).status_code == 200


class Proxy:
    """Stands between a server and the real Redis, and may stop passing anything on."""

    def __init__(self) -> None:
        self.hang = False

    async def start(self) -> str:
        assert REAL_REDIS
        address = REAL_REDIS.split("//")[1]
        self._host, port = address.split("/")[0].split(":")
        self._port = int(port)
        server = await asyncio.start_server(self._serve, "127.0.0.1", 0)
        return f"redis://127.0.0.1:{server.sockets[0].getsockname()[1]}/{address.split('/')[1]}"

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        up_reader, up_writer = await asyncio.open_connection(self._host, self._port)

        async def copy(source: asyncio.StreamReader, target: asyncio.StreamWriter) -> None:
            while data := await source.read(65536):
                if not self.hang:
                    target.write(data)
                    await target.drain()
            target.close()

        await asyncio.gather(
            copy(reader, up_writer), copy(up_reader, writer), return_exceptions=True
        )


async def test_shutdown_stops_calls_when_redis_hangs(deploy: Make, backend: str) -> None:
    if backend != "real":
        pytest.skip("needs a real connection")
    deployment = await deploy()
    proxy = Proxy()
    url = await proxy.start()
    deployment.redis.store = lambda **_: RedisStore(  # type: ignore[method-assign]
        url, namespace=deployment.redis.namespace
    )
    one = await deployment.add("one")
    await one.call()
    proxy.hang = True
    began = time.monotonic()
    await deployment.stop("one")
    assert time.monotonic() - began < 12
    assert len(stopped(deployment)) == 1


async def test_one_error_at_shutdown_does_not_leave_calls_running(deploy: Make) -> None:
    deployment = await deploy()
    one = await deployment.add("one")
    await one.call()

    async def fail(*_: object) -> None:
        raise RedisConnectionError("lost")

    one.store.leaving = fail  # type: ignore[method-assign]
    await deployment.stop("one")
    assert len(stopped(deployment)) == 1


async def test_a_hand_over_that_fails_ends_the_call_instead(deploy: Make) -> None:
    deployment = await deploy()
    one = await deployment.add("one")
    await deployment.add("two")
    call = await one.call()

    async def fail(*_: object) -> list[str]:
        raise RedisConnectionError("lost")

    one.store.hand_over = fail  # type: ignore[method-assign]
    await deployment.stop("one")
    assert any(call.sid in name for name in stopped(deployment))


async def test_calls_are_not_handed_to_a_server_that_crashed_just_now(
    deploy: Make, backend: str
) -> None:
    if backend != "real":
        pytest.skip("needs a real connection")
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    await one.call()
    tasks = (*two.store._tasks, *two.server._loop_tasks)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    left = deployment._stacks.pop("two")  # nothing says goodbye; its name is still fresh
    await deployment.stop("one")
    assert len(stopped(deployment)) == 1
    await left.aclose()


# Owners


async def test_a_paused_owner_does_not_stop_a_call_that_lives_elsewhere(deploy: Make) -> None:
    clock = Clock()
    deployment = await deploy(clock=clock)
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    get, paused = one.store.get, []

    async def get_then_pause(sid: str) -> Any:
        record = await get(sid)
        if not paused:
            paused.append(1)
            clock.now += timedelta(seconds=60)
            await one.miss_a_renewal()
            assert (await two.store.place(sid, gone=one.store.server_id)).where == "taken"
            assert (await two.post(call, "heartbeat")).status_code == 200
        return record

    one.store.get = get_then_pause  # type: ignore[method-assign]
    with pytest.raises(Exception, match=call.sid):
        await one.server._sweep_session(call.sid)
    session = await two.store.get(call.sid)
    assert session is not None and session.status == "active"
    assert stopped(deployment) == set()


async def test_a_failover_that_lost_its_call_says_try_again(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    reserve = one.store.reserve

    async def late(session: Any, *, limit: int) -> bool:
        await one.miss_a_renewal()
        await two.store.place(call.sid, gone=one.store.server_id)
        return await reserve(session, limit=limit)

    one.store.reserve = late  # type: ignore[method-assign]
    body = {"from_provider": "anam", "reason": "stall", "expected_attempt": 1}
    answer = await one.post(call, "failover", body)
    # The browser asks again after this code, also in earlier versions.
    assert answer.status_code == 503 and answer.json()["detail"] == {"error": "server_error"}


async def test_a_server_that_missed_the_news_cuts_its_reply_off(deploy: Make) -> None:
    go, cancelled = asyncio.Event(), []

    async def brain(_: BrainContext) -> AsyncIterator[str]:
        try:
            yield "part "
            await go.wait()
            yield "rest"
        except (asyncio.CancelledError, GeneratorExit):
            cancelled.append(1)
            raise

    deployment = await deploy(brain=brain)
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    reply = asyncio.create_task(one.ask(call, "hello"))
    await asyncio.sleep(0.3)
    await one.miss_a_renewal()
    assert (await two.store.place(call.sid, gone=one.store.server_id)).where == "taken"
    assert one.server._relay is not None
    one.server._relay.receive(store_module._LISTENING_AGAIN)  # what the store reports then
    async with asyncio.timeout(5):
        assert spoken(await reply) == "part "
    assert cancelled == [1]


async def kill_channels(deployment: Deployment) -> None:
    client = deployment.redis.client()
    for connection in await client.client_list(_type="pubsub"):
        await client.client_kill_filter(_id=connection["id"])


async def test_a_short_loss_of_the_channel_does_not_move_a_call(
    deploy: Make, backend: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    if backend != "real":
        pytest.skip("needs a real connection")
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    pubsub = one.store._redis.pubsub
    ready = time.monotonic() + 1.5

    def slow(**options: Any) -> Any:
        if time.monotonic() < ready:
            raise RedisConnectionError("not yet")
        return pubsub(**options)

    monkeypatch.setattr(one.store._redis, "pubsub", slow)
    await kill_channels(deployment)
    assert (await two.post(call, "heartbeat")).status_code == 200
    assert await one.store.own(call.sid)


async def test_a_server_that_hears_nothing_opens_its_channel_again(
    deploy: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(store_module, "_RENEW_SECONDS", 0.2)
    monkeypatch.setattr(store_module, "_DEAF_SECONDS", 0.6)
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    deaf, send, echoes = [True], one.store.send, []

    async def lossy(server: str, message: bytes) -> bool:
        if message == store_module._ECHO:
            echoes.append(1)
            if deaf[0]:
                return True  # a half-open connection: Redis accepts it, nothing arrives
        return await send(server, message)

    monkeypatch.setattr(one.store, "send", lossy)
    renewed = []
    renew = one.store._renew

    async def count() -> None:
        renewed.append(1)
        await renew()

    monkeypatch.setattr(one.store, "_renew", count)
    await asyncio.sleep(2.5)
    assert echoes and len(renewed) < len(echoes)  # it lets its name run out
    deaf[0] = False
    await asyncio.sleep(1.5)
    assert (await two.post(call, "heartbeat")).status_code == 200


async def test_a_bad_message_does_not_make_a_server_deaf(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    for message in (b"not json", b"[]\n", b'{"kind":"later"}\n', b'{"kind":"http"}\n'):
        await two.store.send(one.store.server_id, message)
    assert (await two.post(call, "heartbeat")).status_code == 200


# Redis loses or cannot read something


async def test_after_redis_lost_its_keys_calls_are_still_handed_over(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    client = deployment.redis.client()
    async for name in client.scan_iter(f"{deployment.redis.namespace}:*"):
        await client.delete(name)
    await one.store._renew()
    await two.store._renew()
    call = await one.call()
    await deployment.stop("one")
    session = await two.store.get(call.sid)
    assert session is not None and session.status == "active"


async def test_a_call_whose_record_is_lost_is_stopped(deploy: Make) -> None:
    clock = Clock()
    deployment = await deploy(clock=clock)
    one = await deployment.add("one")
    call = await one.call()
    client = deployment.redis.client()
    async for name in client.scan_iter(f"{deployment.redis.namespace}:*"):
        await client.delete(name)
    assert (await one.post(call, "heartbeat")).status_code == 404
    await one.server._sweep_heartbeats()
    await one.server.sweep()  # also with a provider listing
    assert stopped(deployment) == set()  # it may be a moment with the wrong Redis
    clock.now += timedelta(seconds=10)
    refused = []
    stop = deployment.adapters["anam"].stop

    async def once(identifier: str) -> None:
        if not refused:
            refused.append(1)
            raise httpx.ConnectError("down")
        await stop(identifier)

    deployment.adapters["anam"].stop = once  # type: ignore[method-assign]
    await one.server._sweep_heartbeats()
    assert refused and stopped(deployment) == set()
    await one.server._sweep_heartbeats()  # it is tried again until it works
    assert len(stopped(deployment)) == 1
    assert one.server._running_calls == {} and one.server._missing_records == {}


async def test_a_record_that_comes_back_costs_no_call(deploy: Make) -> None:
    clock = Clock()
    deployment = await deploy(clock=clock)
    one = await deployment.add("one")
    call = await one.call()
    client = deployment.redis.client()
    prefix = deployment.redis.namespace
    kept = {name: await client.dump(name) async for name in client.scan_iter(f"{prefix}:*")}
    await client.delete(*kept)
    await one.server._sweep_heartbeats()
    for name, value in kept.items():
        await client.restore(name, 0, value, replace=True)
    for _ in range(2):
        clock.now += timedelta(seconds=10)
        await one.server._sweep_heartbeats()
    assert stopped(deployment) == set() and one.server._missing_records == {}
    assert (await one.post(call, "heartbeat")).status_code == 200


async def test_nothing_is_remembered_of_calls_that_are_over(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    calls = [await one.call() for _ in range(3)]
    await one.server._sweep_heartbeats()
    assert len(one.server._running_calls) == 3
    await two.post(calls[0], "end")
    await one.miss_a_renewal()
    await two.store.place(calls[1].sid, gone=one.store.server_id)
    await one.server._sweep_heartbeats()
    assert set(one.server._running_calls) == {calls[2].sid}
    assert len(stopped(deployment)) == 1


async def write(deployment: Deployment, call: Call, change: Callable[[Any], None]) -> None:
    client = deployment.redis.client()
    name = f"{deployment.redis.namespace}:session:{call.sid}"
    data = json.loads(await client.get(name))
    change(data)
    await client.set(name, json.dumps(data))


async def test_settings_of_a_later_version_are_left_out(deploy: Make) -> None:
    deployment = await deploy()
    one = await deployment.add("one")
    call = await one.call()

    def later(data: Any) -> None:
        data["persona"]["idle"] = {"after_seconds": 60, "end_after_seconds": 60, "new": 1}
        data["persona"]["input"]["mode"] = "telepathy"
        data["persona"]["providers"]["anam"]["director_notes"] = {"preset_style": "new style"}

    await write(deployment, call, later)
    session = await one.store.get(call.sid)
    assert session is not None and session.persona.idle is not None
    assert session.persona.idle.after_seconds == 60
    assert session.persona.input.mode == "hands_free"
    assert (await one.post(call, "heartbeat")).status_code == 200


async def test_one_unreadable_record_does_not_stop_the_watchdog(
    deploy: Make, caplog: pytest.LogCaptureFixture
) -> None:
    clock = Clock()
    deployment = await deploy(clock=clock)
    one = await deployment.add("one")
    bad, good = await one.call(), await one.call()
    await write(deployment, bad, lambda data: data.pop("attempts"))
    clock.now += timedelta(hours=1)
    await one.server._sweep_heartbeats()
    assert any(good.sid in name for name in stopped(deployment))
    assert "cluster.unreadable_record" in caplog.text
    assert [s.id for s in await one.store.list_active()] == []


# The same results as on one server


async def test_the_applications_dependencies_run_on_every_server(deploy: Make) -> None:
    deployment = await deploy()
    nodes = [await deployment.add("one"), await deployment.add("two")]
    call = await nodes[0].call()

    async def blocked() -> None:
        raise HTTPException(418)

    for node in nodes:
        app = FastAPI()
        app.include_router(
            node.server.router, prefix="/api/persona", dependencies=[Depends(blocked)]
        )
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://x") as http:
            path = f"/api/persona/sessions/{call.sid}/heartbeat"
            assert (await http.post(path, headers=call.auth)).status_code == 418


async def test_half_a_character_is_kept_as_in_memory(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    marker = make_marker(call.sid, call.key)
    body = (
        f'{{"stream":true,"messages":[{{"role":"system","content":"{marker}"}},'
        '{"role":"user","content":"hi \\ud83d"}]}'
    )
    answer = await two.http.post(
        "/persona/brain/v1/chat/completions",
        content=body,
        headers={"Authorization": f"Bearer {SECRET}"},
    )
    assert spoken(answer) == "echo hi \ud83d"
    session = await one.store.get(call.sid)
    assert session is not None and session.history[0].text == "hi \ud83d"


@pytest.mark.parametrize(
    "auth", [{"until": utcnow()}, {"groups": ("a",)}, {5: 1}, {"n": float("nan")}, {"o": object()}]
)
async def test_values_that_would_change_are_refused(deploy: Make, auth: Any) -> None:
    async def authorize(_: Any) -> Any:
        return auth

    one = await (await deploy(options={"authorize": authorize})).add("one")
    assert (await one.start()).status_code == 500
    assert await one.store.list_active() == []


async def test_dates_in_a_personas_metadata_are_refused(deploy: Make) -> None:
    persona = {**PERSONA, "metadata": {"since": date(2024, 1, 1)}}
    one = await (await deploy(persona=persona)).add("one")
    assert (await one.start()).status_code == 500


# Large and hostile requests


async def test_a_large_request_is_not_sent_over_the_channel(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    send, sizes = two.store.send, []

    async def measure(server: str, message: bytes) -> bool:
        sizes.append(len(message))
        return await send(server, message)

    two.store.send = measure  # type: ignore[method-assign]
    turns = [{"role": "user", "text": "x" * 4000, "provider": "anam"}] * 50
    assert (await two.post(call, "transcript", {"turns": turns})).status_code == 200
    session = await two.store.get(call.sid)
    assert session is not None and len(session.history) == 50
    assert max(sizes) < 40_000
    names = [n async for n in two.store._redis.scan_iter(f"{two.store._prefix}body:*")]
    assert names == []


async def test_strangers_do_not_reach_the_owner(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    sent: list[bytes] = []
    send = two.store.send

    async def record(server: str, message: bytes) -> bool:
        if message != store_module._ECHO:
            sent.append(message)
        return await send(server, message)

    two.store.send = record  # type: ignore[method-assign]
    path = f"/persona/sessions/{call.sid}"
    for headers in ({}, {"Authorization": "Bearer wrong"}):
        for action in ("transcript", "heartbeat", "end"):
            answer = await two.http.post(f"{path}/{action}", content=b"{}", headers=headers)
            assert answer.status_code in (401, 422)
    assert sent == []
    beacon = await two.http.post(f"{path}/end", json={"client_token": call.token})
    assert beacon.json() == {"ok": True, "stop": "confirmed"} and sent


# Messages


async def slow_heartbeat(node: Node) -> None:
    live = node.server._live

    async def slow(sid: str) -> Any:
        await asyncio.sleep(1.5)
        return await live(sid)

    node.server._live = slow  # type: ignore[method-assign]


async def test_one_lost_word_does_not_fail_a_slow_request(
    deploy: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(_relay, "_BUSY_SECONDS", 0.2)
    monkeypatch.setattr(_relay, "_SILENCE_SECONDS", 0.9)
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    send, failed = one.store.send, []

    async def once(server: str, message: bytes) -> bool:
        if b'"busy"' in message and not failed:
            failed.append(1)
            raise RedisConnectionError("lost")
        return await send(server, message)

    one.store.send = once  # type: ignore[method-assign]
    await slow_heartbeat(one)
    assert (await two.post(call, "heartbeat")).status_code == 200
    assert failed


async def test_a_part_that_arrives_twice_is_used_once(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    send = one.store.send

    async def twice(server: str, message: bytes) -> bool:
        await send(server, message)
        return await send(server, message)

    one.store.send = twice  # type: ignore[method-assign]
    assert spoken(await two.ask(call, "hello")) == "echo hello"
    assert (await two.post(call, "heartbeat")).status_code == 200


async def test_forked_workers_are_different_servers(deploy: Make) -> None:
    """``gunicorn --preload`` makes the store once, and every worker begins with a copy."""
    deployment = await deploy()
    make, ids = deployment.redis.store, []

    def forked(**options: Any) -> RedisStore:
        store = make(**options)
        store.server_id = "the same in every worker"
        return store

    deployment.redis.store = forked  # type: ignore[method-assign]
    for name in ("one", "two"):
        ids.append((await deployment.add(name)).store.server_id)
    assert len(set(ids)) == 2 and "the same in every worker" not in ids


# Many calls


@pytest.mark.parametrize("others", [0, 1])
async def test_a_restart_with_many_calls_on_a_slow_redis(deploy: Make, others: int) -> None:
    count = 200
    deployment = await deploy(options={"max_concurrent_sessions": 500})
    one = await deployment.add("one")
    for number in range(others):
        await deployment.add(f"other-{number}")
    calls = [await one.call() for _ in range(count)]
    get = one.store.get
    reads = []

    async def slow(sid: str) -> Any:
        reads.append(sid)
        await asyncio.sleep(0.02)
        return await get(sid)

    one.store.get = slow  # type: ignore[method-assign]
    began = time.monotonic()
    await deployment.stop("one")
    assert time.monotonic() - began < 12
    if others:
        assert stopped(deployment) == set()
        assert len(reads) < count
        store = deployment.redis.store()
        assert len(await store.list_active()) == count
    else:
        assert len(stopped(deployment)) == count
    assert len({call.sid for call in calls}) == count


@pytest.mark.parametrize("own_client", [False, True])
async def test_many_requests_at_once_wait_for_a_connection(
    deploy: Make, backend: str, own_client: bool
) -> None:
    if backend != "real":
        pytest.skip("needs real connections")
    deployment = await deploy(options={"max_concurrent_sessions": 500})
    if not own_client:  # that one has 100 connections and refuses to open more
        deployment.redis.store = lambda **_: RedisStore(  # type: ignore[method-assign]
            REAL_REDIS, namespace=deployment.redis.namespace
        )
    one = await deployment.add("one")
    calls = [await one.call() for _ in range(150)]
    answers = await asyncio.gather(*(one.post(call, "heartbeat") for call in calls))
    assert {answer.status_code for answer in answers} == {200}


async def test_large_requests_for_a_lost_server_do_not_delay_other_calls(
    deploy: Make, monkeypatch: pytest.MonkeyPatch
) -> None:
    deployment = await deploy()
    one, two, three = [await deployment.add(name) for name in ("one", "two", "three")]
    stuck, healthy = await one.call(), await three.call()
    for task in one.store._tasks:
        task.cancel()
    await asyncio.gather(*one.store._tasks, return_exceptions=True)
    turns = {"turns": [{"role": "user", "text": "x" * 4000, "provider": "anam"}] * 20}
    waiting = [asyncio.create_task(two.post(stuck, "transcript", turns)) for _ in range(6)]
    await asyncio.sleep(0.2)
    began = time.monotonic()
    assert (await two.post(healthy, "transcript", turns)).status_code == 200
    assert time.monotonic() - began < 1.5
    await one.miss_a_renewal()
    assert {answer.status_code for answer in await asyncio.gather(*waiting)} == {200}
    assert two.server._relay is not None and two.server._relay._large == {}


# Shutdown of a server in trouble


async def test_a_server_that_was_cut_off_leaves_moved_calls_alone(
    deploy: Make, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    await one.store._renew()  # it knows of the other server

    async def fail(*_: object) -> Any:
        raise RedisConnectionError("cut off")

    monkeypatch.setattr(one.store, "_run", fail)
    monkeypatch.setattr(store_module, "_ALIVE_SECONDS", 0.2)
    await one.miss_a_renewal()
    assert (await two.store.place(call.sid, gone=one.store.server_id)).where == "taken"
    await asyncio.sleep(0.3)
    await deployment.stop("one")
    assert stopped(deployment) == set()
    assert "cluster.calls_left" in caplog.text
    monkeypatch.undo()
    assert (await two.post(call, "heartbeat")).status_code == 200


async def test_shutdown_with_a_reply_running_stops_the_call_when_redis_hangs(
    deploy: Make, backend: str
) -> None:
    if backend != "real":
        pytest.skip("needs a real connection")

    async def brain(_: BrainContext) -> AsyncIterator[str]:
        yield "part"
        await asyncio.Event().wait()

    deployment = await deploy(brain=brain)
    proxy = Proxy()
    url = await proxy.start()
    deployment.redis.store = lambda **_: RedisStore(  # type: ignore[method-assign]
        url, namespace=deployment.redis.namespace
    )
    one = await deployment.add("one")
    call = await one.call()
    reply = asyncio.create_task(one.ask(call, "story"))
    await asyncio.sleep(0.5)
    proxy.hang = True
    began = time.monotonic()
    await deployment.stop("one")
    assert time.monotonic() - began < 13
    assert len(stopped(deployment)) == 1
    await reply


async def test_a_start_that_lost_its_call_stops_what_it_started(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    tavus = deployment.adapters["tavus"]
    start = tavus.start

    async def late(*values: Any) -> dict[str, str]:
        credentials = await start(*values)
        await one.miss_a_renewal()
        assert (await two.store.place(call.sid, gone=one.store.server_id)).where == "taken"
        return credentials

    tavus.start = late  # type: ignore[method-assign]
    body = {"from_provider": "anam", "reason": "stall", "expected_attempt": 1}
    answer = await one.post(call, "failover", body)
    assert answer.status_code == 503 and answer.json()["detail"] == {"error": "server_error"}
    assert set(tavus.started) == tavus.stopped and tavus.stopped


# Records nobody here can read


async def test_an_unreadable_call_still_ends_at_its_limits(deploy: Make) -> None:
    clock = Clock()
    deployment = await deploy(clock=clock, options={"max_concurrent_sessions": 1})
    one = await deployment.add("one")
    call = await one.call()
    broken = {"engine": "of a later version", "external_voice_id": "v"}
    await write(
        deployment, call, lambda data: data["persona"]["providers"]["tavus"].update(tts=broken)
    )
    # The unknown engine is left out, and without one the voice cannot be read.
    with pytest.raises(ValueError, match="engine"):
        await one.store.get(call.sid)
    await one.server._sweep_heartbeats()
    assert stopped(deployment) == set()
    clock.now += timedelta(minutes=20)
    await one.server._sweep_heartbeats()
    assert len(stopped(deployment)) == 1
    assert (await one.start()).status_code == 200  # its place is free again


async def test_an_unreadable_call_of_another_server_does_not_stop_the_watchdog(
    deploy: Make,
) -> None:
    clock = Clock()
    deployment = await deploy(clock=clock)
    one, two = await deployment.add("one"), await deployment.add("two")
    moved, good = await one.call(), await one.call()
    await one.server._sweep_heartbeats()
    await one.miss_a_renewal()
    assert (await two.store.place(moved.sid, gone=one.store.server_id)).where == "taken"
    await one.store._renew()
    await write(deployment, moved, lambda data: data.pop("attempts"))
    clock.now += timedelta(hours=1)
    await one.server._sweep_heartbeats()
    assert any(good.sid in name for name in stopped(deployment))


async def test_a_missing_token_entry_is_read_from_the_record(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()
    await deployment.redis.client().delete(f"{deployment.redis.namespace}:token:{call.sid}")
    assert (await two.post(call, "heartbeat")).status_code == 200


async def test_headers_of_the_applications_dependencies_stay(deploy: Make) -> None:
    deployment = await deploy()
    nodes = [await deployment.add("one"), await deployment.add("two")]
    call = await nodes[0].call()

    async def mark(response: Response) -> None:
        response.headers["x-app"] = "yes"

    for node in nodes:
        app = FastAPI()
        app.include_router(node.server.router, prefix="/persona", dependencies=[Depends(mark)])
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://x") as http:
            answer = await http.post(f"/persona/sessions/{call.sid}/heartbeat", headers=call.auth)
            assert (answer.status_code, answer.headers["x-app"]) == (200, "yes")


async def test_a_call_somebody_works_on_is_handed_over_when_that_is_done(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    call = await one.call()

    async def work() -> None:
        async with one.server._locks.hold(call.sid):
            await asyncio.sleep(2.5)

    working = asyncio.create_task(work())
    await asyncio.sleep(0.05)
    await deployment.stop("one")
    await working
    session = await two.store.get(call.sid)
    assert session is not None and session.status == "active"


async def test_a_hand_over_whose_answer_is_lost_ends_no_call(deploy: Make) -> None:
    deployment = await deploy()
    one, two = await deployment.add("one"), await deployment.add("two")
    calls = [await one.call() for _ in range(5)]
    run = one.store._run

    async def lossy(script: str, *args: object) -> Any:
        answer = await run(script, *args)
        if script is store_module._HAND_OVER:
            raise RedisConnectionError("answer lost")
        return answer

    one.store._run = lossy  # type: ignore[method-assign]
    await deployment.stop("one")
    assert stopped(deployment) == set()
    for call in calls:
        assert (await two.post(call, "heartbeat")).status_code == 200


async def test_an_unreadable_call_without_an_id_keeps_its_place_until_its_deadline(
    deploy: Make,
) -> None:
    clock = Clock()
    deployment = await deploy(clock=clock, options={"max_concurrent_sessions": 1})
    one = await deployment.add("one")
    call = await one.call()

    def later(data: Any) -> None:
        data["attempts"][0]["provider_session_id"] = None
        data["persona"]["name"] = 5

    await write(deployment, call, later)
    clock.now += timedelta(minutes=3)  # its browser is gone
    await one.server._sweep_heartbeats()
    assert (await one.start()).status_code == 429
    clock.now += timedelta(minutes=20)
    await one.server._sweep_heartbeats()
    assert (await one.start()).status_code == 200
