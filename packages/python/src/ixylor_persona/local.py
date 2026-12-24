"""Try an application on your own computer, without provider keys, avatars or cost.

:func:`local_persona_server` replaces Anam and Tavus with stand-ins. Everything else is the
normal server: your brain function, sessions, limits, push to talk and callbacks. Pair it with
``localAdapters`` from ``@ixylor/persona/local`` in the browser. Never use it in production.
"""

from __future__ import annotations

import json
import logging
import os
import secrets
from collections.abc import AsyncIterator
from ipaddress import ip_address

from fastapi import HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field
from starlette.types import Message

from .brain import Brain
from .config import Persona
from .marker import make_marker
from .models import BrainContext, Session
from .server import PersonaServer
from .testing import FakeProviderAdapter

_log = logging.getLogger("ixylor_persona.local")
_PROVIDER_SETTINGS = (
    "adapters",
    "anam_api_key",
    "tavus_api_key",
    "public_base_url",
    "brain_secret",
    "brain_mode",
)


_NEAR = frozenset(("localhost", "127.0.0.1", "::1"))


class _LocalAdapter(FakeProviderAdapter):
    """A stand-in provider whose session id is a secret only the call's own browser knows."""

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        identifier = "local-" + secrets.token_urlsafe(32)
        self.started[identifier] = session.id
        self.keys[identifier] = session.attempt_key()
        if self.name == "anam":
            return {"type": "anam", "session_token": identifier, "conversation_id": identifier}
        return {
            "type": "tavus",
            "conversation_id": identifier,
            "room_url": "https://local.invalid",
            "meeting_token": "local",
        }


class _Say(BaseModel):
    call: str = Field(min_length=1, max_length=128)
    text: str = Field(min_length=1, max_length=4000)


async def _repeat(ctx: BrainContext) -> AsyncIterator[str]:
    yield f"You said: {ctx.messages[-1]['content']}"


def _is_this_computer(request: Request) -> bool:
    try:
        near = request.client is not None and ip_address(request.client.host).is_loopback
    except ValueError:
        return False
    # Behind a proxy on this computer every caller looks near: refuse what a proxy forwarded
    # for someone else, and names other than this computer's own (DNS rebinding).
    forwarded = request.headers.get("x-forwarded-for", "")
    callers = [part.strip() for part in forwarded.split(",") if part.strip()]
    host = request.headers.get("host", "").rsplit(":", 1)[0].strip("[]").lower()
    return (
        near
        and all(caller in _NEAR or caller.startswith("::ffff:127.") for caller in callers)
        and (host in _NEAR or host.endswith(".localhost"))
    )


def local_persona_server(brain: Brain | None = None, **options: object) -> PersonaServer:
    """Return a :class:`PersonaServer` that runs calls locally, with no provider and no cost.

    ``brain`` answers the user, by default by repeating what was said. ``options`` are those of
    :class:`PersonaServer` except the provider settings. Raises ``ValueError`` when provider
    keys are configured, so a deployment meant to be real never runs in this mode. The extra
    route that carries what the user "says" only answers requests from this computer.
    """
    refused = [name for name in _PROVIDER_SETTINGS if name in options]
    if refused:
        raise ValueError("local mode does not accept " + ", ".join(refused))
    if any(os.environ.get(name) for name in ("ANAM_API_KEY", "TAVUS_API_KEY")):
        raise ValueError(
            "local mode refuses to start while ANAM_API_KEY or TAVUS_API_KEY is set. "
            "Use PersonaServer for real calls."
        )
    adapters = {"anam": _LocalAdapter("anam"), "tavus": _LocalAdapter("tavus")}
    server = PersonaServer(
        brain=brain if brain is not None or "brains" in options else _repeat,
        adapters=adapters,  # type: ignore[arg-type]
        public_base_url="https://local.invalid",
        brain_secret=secrets.token_urlsafe(32),
        **options,  # type: ignore[arg-type]
    )
    _log.warning(
        "Local mode: no avatar provider is used. Do not deploy this server.",
        extra={"event": "local_mode.enabled"},
    )

    @server.router.post("/local/say", response_model=None)
    async def say(payload: _Say, request: Request) -> Response:
        if not _is_this_computer(request):
            raise HTTPException(403, detail={"error": "local_only"})
        adapter = next((a for a in adapters.values() if payload.call in a.started), None)
        if adapter is None or payload.call in adapter.stopped:
            raise HTTPException(404, detail={"error": "session_not_found"})
        marker = make_marker(adapter.started[payload.call], adapter.keys[payload.call])
        body = json.dumps(
            {
                "stream": True,
                "messages": [
                    {"role": "system", "content": marker},
                    {"role": "user", "content": payload.text},
                ],
            }
        ).encode()
        sent = False

        async def receive() -> Message:
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await request.receive()  # reports that the browser went away

        return await server._answer(Request(request.scope, receive=receive))

    return server
