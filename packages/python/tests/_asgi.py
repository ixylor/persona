"""Exercise FastAPI routes with their installed lifespan."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI


@asynccontextmanager
async def asgi_client(
    app: FastAPI, *, lifespan: bool = True, raise_errors: bool = True
) -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, raise_app_exceptions=raise_errors),
        base_url="http://test",
    ) as client:
        if lifespan:
            async with app.router.lifespan_context(app):
                yield client
        else:
            yield client
