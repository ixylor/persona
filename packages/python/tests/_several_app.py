"""A small deployment for test_several_processes.py, started with uvicorn."""

import asyncio
import os
from collections.abc import AsyncIterator

from _several import PERSONA, SECRET
from fastapi import FastAPI

from ixylor_persona import BrainContext, InMemoryStore, PersonaServer
from ixylor_persona.redis import RedisStore
from ixylor_persona.testing import FakeProviderAdapter


async def brain(ctx: BrainContext) -> AsyncIterator[str]:
    text = ctx.messages[-1]["content"]
    yield f"{os.getpid()}|"
    for word in range(40 if text.startswith("long") else 1):
        yield f"{text} {word} "
        if text.startswith("long"):
            await asyncio.sleep(0.1)


url = os.environ.get("SEVERAL_REDIS")
server = PersonaServer(
    personas=[PERSONA],
    brain=brain,
    public_base_url="https://host",
    brain_secret=SECRET,
    adapters={"anam": FakeProviderAdapter("anam"), "tavus": FakeProviderAdapter("tavus")},
    max_concurrent_sessions=5,
    store=RedisStore(url, namespace=os.environ["SEVERAL_NAME"]) if url else InMemoryStore(),
)
app = FastAPI(lifespan=server.lifespan)
app.include_router(server.router, prefix="/persona")


@app.get("/pid")
async def pid() -> int:
    return os.getpid()
