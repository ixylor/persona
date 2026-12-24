"""Runnable fake or real persona server."""

from __future__ import annotations

import hmac
import json
import os
import secrets
import time
from collections import deque
from pathlib import Path

import httpx
from brains import get_brain
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from ixylor_persona import PersonaServer
from ixylor_persona.config import Persona, env_settings, load_personas
from ixylor_persona.marker import placeholder
from ixylor_persona.testing import FakeProviderAdapter
from pydantic import BaseModel, Field

EXAMPLE_DIR = Path(__file__).resolve().parent
load_dotenv(EXAMPLE_DIR / ".env")
REPO_DIR = EXAMPLE_DIR.parent.parent
REPO_ENV = REPO_DIR / ".env"
if REPO_ENV.is_file() and (REPO_DIR / "packages/python/pyproject.toml").is_file():
    load_dotenv(REPO_ENV)
PERSONAS = EXAMPLE_DIR / "personas"
REQUIRED_REAL = (
    "ANAM_API_KEY",
    "TAVUS_API_KEY",
    "TAVUS_PAL_ID",
    "PERSONA_BRAIN_SECRET",
    "PERSONA_TAVUS_CALLBACK_SECRET",
    "PERSONA_PUBLIC_BASE_URL",
    "ANAM_LLM_ID",
    "PERSONA_DEMO_ACCESS_KEY",
)
FAKE_BRAIN_SECRET = "fake-brain-secret"
"""Fixed secret of fake mode only: no provider exists, nothing is paid, nothing is protected."""
ACCESS_HEADER = "X-Demo-Access-Key"
MODE_HEADER = "X-Demo-Expected-Mode"
SESSIONS_PER_WINDOW = 5
WINDOW_SECONDS = 60.0


class _Say(BaseModel):
    """What a user said to the fake provider."""

    text: str = Field(min_length=1, max_length=4000)


class _RateLimit:
    """Sliding-window limit of session creations per client address (single process)."""

    def __init__(self, limit: int, window: float) -> None:
        self._limit = limit
        self._window = window
        self._hits: dict[str, deque[float]] = {}

    def allow(self, key: str, now: float) -> bool:
        hits = self._hits.setdefault(key, deque())
        while hits and now - hits[0] > self._window:
            hits.popleft()
        if len(hits) >= self._limit:
            return False
        hits.append(now)
        return True


def _personas(mode: str) -> list[Persona]:
    """Load the demo persona and support the SDK version in standalone requirements."""
    personas = load_personas(PERSONAS)
    if mode == "real" and "tavus_pal_id" not in env_settings():
        pal_id = os.getenv("TAVUS_PAL_ID")
        for persona in personas:
            if (
                pal_id
                and persona.providers.tavus is not None
                and not persona.providers.tavus.pal_id
            ):
                persona.providers.tavus.pal_id = pal_id
    return personas


def create_app() -> FastAPI:
    """Construct the app using current environment settings."""
    mode = os.getenv("PERSONA_MODE", "real")
    if mode not in ("fake", "real"):
        raise ValueError("PERSONA_MODE must be fake or real")
    limiter = _RateLimit(SESSIONS_PER_WINDOW, WINDOW_SECONDS)
    access_key = os.getenv("PERSONA_DEMO_ACCESS_KEY", "")
    paid_fake = mode == "fake" and os.getenv("PERSONA_FAKE_PAID_LLM") == "1"
    if paid_fake and ("PERSONA_BRAIN_ORDER" not in os.environ or not access_key):
        raise ValueError(
            "Paid fake mode requires PERSONA_BRAIN_ORDER and PERSONA_DEMO_ACCESS_KEY"
        )

    def has_access_key(request: Request) -> bool:
        given = request.headers.get(ACCESS_HEADER, "")
        return hmac.compare_digest(given.encode(), access_key.encode())

    async def authorize(request: Request) -> dict[str, object] | None:
        """Admit a session only for this demo's mode, its access key and within the rate limit."""
        if request.headers.get(MODE_HEADER) != mode:
            # The page believes the server runs another mode: never start (paid) sessions.
            return None
        if (mode == "real" or paid_fake) and not has_access_key(request):
            return None
        client = request.client.host if request.client else "unknown"
        if not limiter.allow(client, time.monotonic()):
            raise HTTPException(429, detail={"error": "rate_limited"})
        return {"demo": mode}

    shared: dict[str, object] = {
        "personas": _personas(mode),
        "max_concurrent_sessions": 1,
        "dev_mode": False,
        "log_json": os.getenv("PERSONA_LOG_JSON") == "1",
        "authorize": authorize,
    }
    if mode == "fake" and not paid_fake:
        shared["brain"] = get_brain("demo")
    elif "PERSONA_BRAIN_ORDER" not in os.environ:
        shared["brain"] = get_brain(os.getenv("PERSONA_BRAIN", "demo"))
    if mode == "fake":
        fake_brain_secret = (
            secrets.token_urlsafe(32) if paid_fake else FAKE_BRAIN_SECRET
        )
        server = PersonaServer.from_env(
            **shared,
            public_base_url="http://localhost:8000",
            brain_secret=fake_brain_secret,
            brain_mode="sdk",
            adapters={
                "anam": FakeProviderAdapter("anam"),
                "tavus": FakeProviderAdapter("tavus"),
            },
        )
    else:
        missing = [key for key in REQUIRED_REAL if not os.getenv(key)]
        if missing:
            raise ValueError(
                "Missing real-mode environment variables: " + ", ".join(missing)
            )
        server = PersonaServer.from_env(
            **shared,
            public_base_url=os.environ["PERSONA_PUBLIC_BASE_URL"],
            brain_secret=os.environ["PERSONA_BRAIN_SECRET"],
            anam_api_key=os.environ["ANAM_API_KEY"],
            tavus_api_key=os.environ["TAVUS_API_KEY"],
            tavus_callback_secret=os.environ["PERSONA_TAVUS_CALLBACK_SECRET"],
            anam_llm_id=os.environ["ANAM_LLM_ID"],
        )
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")

    @app.exception_handler(RequestValidationError)
    async def invalid_request(
        _request: Request, error: RequestValidationError
    ) -> JSONResponse:
        """Report a short field path only: FastAPI's default body echoes the submitted values."""
        issues = error.errors()
        location = issues[0].get("loc", ()) if issues else ()
        field = ".".join(str(part)[:32] for part in location)[:128]
        return JSONResponse(
            {"error": "invalid_request", "field": field}, status_code=422
        )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["http://localhost:3000"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/persona-example/config")
    async def config() -> dict[str, object]:
        return {"mode": mode, "access_key_required": mode == "real" or paid_fake}

    if mode == "fake":

        @app.post("/persona-example/fake-provider/{session_id}/respond")
        async def fake_respond(
            session_id: str, body: _Say, request: Request
        ) -> dict[str, str]:
            """Stand-in for a provider's LLM call: ask the SDK brain route, as Anam/Tavus do.

            The reply passes the same gate as real provider calls (push-to-talk commits,
            session status), so the browser demo exercises it end to end.
            """
            if paid_fake and not has_access_key(request):
                raise HTTPException(401, detail={"error": "unauthorized"})
            # A real provider's marker names the attempt it was created for; the fake
            # provider speaks for the session's newest attempt (SPEC §5.1 item 3a).
            session = await server.store.get(session_id)
            key = session.attempts[-1].key if session and session.attempts else None
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://internal"
            ) as c:
                response = await c.post(
                    "/persona/brain/chat/completions",
                    headers={"Authorization": f"Bearer {fake_brain_secret}"},
                    json={
                        "model": "fake",
                        "stream": True,
                        "messages": [
                            {"role": "system", "content": placeholder(session_id, key)},
                            {"role": "user", "content": body.text},
                        ],
                    },
                )
            if response.status_code != 200:
                raise HTTPException(
                    response.status_code, detail={"error": "brain_refused"}
                )
            return {"text": _stream_text(response.text).strip()}

    return app


def _stream_text(stream: str) -> str:
    """Concatenate the content deltas of an OpenAI-style server-sent event stream."""
    parts: list[str] = []
    for line in stream.splitlines():
        if not line.startswith("data: ") or line == "data: [DONE]":
            continue
        try:
            chunk = json.loads(line[6:])
        except ValueError:
            continue
        for choice in chunk.get("choices", []) if isinstance(chunk, dict) else []:
            content = (
                choice.get("delta", {}).get("content")
                if isinstance(choice, dict)
                else None
            )
            if isinstance(content, str):
                parts.append(content)
    return "".join(parts)


app = create_app()
