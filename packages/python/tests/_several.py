"""Several servers on one Redis, inside one test process."""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from uuid import uuid4

import fakeredis
import httpx
import pytest
import redis.asyncio as aioredis
from fastapi import FastAPI

from ixylor_persona import BrainContext, PersonaServer, SessionEvent, TranscriptTurn
from ixylor_persona.brain import ptt_text_hash
from ixylor_persona.marker import make_marker
from ixylor_persona.models import utcnow
from ixylor_persona.redis import RedisStore
from ixylor_persona.testing import FakeProviderAdapter

SECRET = "brain-secret"
PERSONA = {
    "name": "coach",
    "prompt": "Coach.",
    "greeting": "Hi",
    "failover": {"order": ["anam", "tavus"]},
    "providers": {
        "anam": {"avatar_id": "avatar", "voice_id": "voice"},
        "tavus": {"face_id": "face", "pal_id": "pal"},
    },
}
REAL_REDIS = os.environ.get("PERSONA_TEST_REDIS_URL")
"""Set it, for example to redis://127.0.0.1:6379/15, to run these tests on a real Redis too."""

backends = pytest.mark.parametrize(
    "backend",
    [
        "fake",
        pytest.param("real", marks=pytest.mark.skipif(not REAL_REDIS, reason="no real Redis")),
    ],
)


class Redis:
    """One Redis, fake or real, with a namespace of its own."""

    def __init__(self, backend: str) -> None:
        self.namespace = f"test-{uuid4().hex}"
        self._fake = fakeredis.FakeServer() if backend == "fake" else None

    def client(self) -> aioredis.Redis:
        if self._fake is not None:
            return fakeredis.FakeAsyncRedis(server=self._fake)
        assert REAL_REDIS
        return aioredis.from_url(REAL_REDIS)

    def store(self, **options: Any) -> RedisStore:
        return RedisStore(client=self.client(), namespace=self.namespace, **options)

    def cut(self, broken: bool) -> None:
        assert self._fake is not None
        self._fake.connected = not broken


async def echo(ctx: BrainContext) -> AsyncIterator[str]:
    yield f"echo {ctx.messages[-1]['content']}"


@dataclass
class Call:
    """A started call, as its browser and provider see it."""

    sid: str
    token: str
    grant: dict[str, Any]
    key: str

    @property
    def auth(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}


@dataclass
class Node:
    """One server of a deployment."""

    name: str
    server: PersonaServer
    store: RedisStore
    http: httpx.AsyncClient
    app: FastAPI
    turns: list[tuple[str, str, str]]
    events: list[tuple[str, str | None, SessionEvent]]

    async def miss_a_renewal(self) -> None:
        """Let its name run on for less time than a server that is well would have left."""
        name = f"{self.store._prefix}server:{self.store.server_id}"
        await self.store._redis.pexpire(name, 3000)

    async def start(self, **body: Any) -> httpx.Response:
        return await self.http.post("/persona/sessions", json={"persona": "coach", **body})

    async def call(self, **body: Any) -> Call:
        response = await self.start(**body)
        assert response.status_code == 200, response.text
        grant = response.json()
        session = await self.store.get(grant["session_id"])
        assert session is not None
        key = session.attempts[-1].key
        return Call(grant["session_id"], grant["client_token"], grant, key)

    async def post(self, call: Call, action: str, body: Any = None) -> httpx.Response:
        return await self.http.post(
            f"/persona/sessions/{call.sid}/{action}", headers=call.auth, json=body
        )

    async def ask(self, call: Call, text: str, *, secret: str = SECRET) -> httpx.Response:
        """What the provider sends when the user said ``text``."""
        return await self.http.post(
            "/persona/brain/v1/chat/completions",
            headers={"Authorization": f"Bearer {secret}"},
            json={
                "stream": True,
                "messages": [
                    {"role": "system", "content": make_marker(call.sid, call.key)},
                    {"role": "user", "content": text},
                ],
            },
        )

    async def commit(self, call: Call, turn_id: str, text: str) -> httpx.Response:
        return await self.post(
            call,
            "turn",
            {"action": "commit", "turn_id": turn_id, "text_sha256": ptt_text_hash(text)},
        )


def spoken(response: httpx.Response) -> str:
    """The words of a streamed reply."""
    assert response.status_code == 200, response.text
    return "".join(
        json.loads(line[6:])["choices"][0]["delta"].get("content", "")
        for line in response.text.splitlines()
        if line.startswith("data: {")
    )


@dataclass
class Deployment:
    """Servers that share one Redis and one provider account."""

    redis: Redis
    brain: Callable[[BrainContext], AsyncIterator[str]] = echo
    clock: Callable[[], datetime] = utcnow
    options: dict[str, Any] = field(default_factory=dict)
    persona: dict[str, Any] = field(default_factory=lambda: PERSONA)
    adapters: dict[str, FakeProviderAdapter] = field(
        default_factory=lambda: {n: FakeProviderAdapter(n) for n in ("anam", "tavus")}  # type: ignore[arg-type]
    )
    turns: list[tuple[str, str, str]] = field(default_factory=list)
    """Server, session and text of every ``on_transcript`` call, in order."""
    events: list[tuple[str, str | None, SessionEvent]] = field(default_factory=list)
    _stacks: dict[str, AsyncExitStack] = field(default_factory=dict)
    _crashed: list[AsyncExitStack] = field(default_factory=list)

    async def add(self, name: str, **options: Any) -> Node:
        store = self.redis.store()

        async def on_transcript(sid: str, turn: TranscriptTurn) -> None:
            self.turns.append((name, sid, f"{turn.role}: {turn.text}"))

        async def on_event(sid: str | None, event: SessionEvent) -> None:
            self.events.append((name, sid, event))

        settings: dict[str, Any] = {
            "personas": [self.persona],
            "brain": self.brain,
            "public_base_url": "https://host",
            "brain_secret": SECRET,
            "tavus_callback_secret": "callback",
            "adapters": self.adapters,
            "clock": self.clock,
            "max_concurrent_sessions": 10,
            "store": store,
            "on_transcript": on_transcript,
            "on_session_event": on_event,
            **self.options,
            **options,
        }
        server = PersonaServer(**settings)
        server._stop_retry_delays = (0.0,)
        app = FastAPI(lifespan=server.lifespan)
        app.include_router(server.router, prefix="/persona")
        stack = AsyncExitStack()
        await stack.enter_async_context(app.router.lifespan_context(app))
        http = await stack.enter_async_context(
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
                base_url=f"http://{name}",
                timeout=30,
            )
        )
        self._stacks[name] = stack
        return Node(name, server, store, http, app, self.turns, self.events)

    async def stop(self, name: str) -> None:
        """Shut one server down as its host does on a restart."""
        await self._stacks.pop(name).aclose()

    async def crash(self, node: Node) -> None:
        """Take a server away without any goodbye: its tasks and its connections are gone."""
        assert node.server._relay is not None
        tasks = (*node.store._tasks, *node.server._loop_tasks, *node.server._relay._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        client = node.store._redis
        await client.delete(f"{self.redis.namespace}:server:{node.store.server_id}")
        # Kept: collected as garbage, it would shut the crashed server down in good order.
        self._crashed.append(self._stacks.pop(node.name))

    async def close(self) -> None:
        for name in reversed(list(self._stacks)):
            await self.stop(name)


async def until(condition: Callable[[], bool | Awaitable[bool]], timeout: float = 5) -> None:
    """Wait for something another task does."""
    async with asyncio.timeout(timeout):
        while True:
            result = condition()
            if result if isinstance(result, bool) else await result:
                return
            await asyncio.sleep(0.01)
