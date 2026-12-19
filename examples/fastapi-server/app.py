"""Runnable fake or real persona server."""

from __future__ import annotations

import os
from pathlib import Path

from brains import get_brain
from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from ixylor_persona import PersonaServer
from ixylor_persona.testing import FakeProviderAdapter

ROOT = Path(__file__).resolve().parents[2]
load_dotenv(ROOT / ".env")
PERSONAS = Path(__file__).parent / "personas"
REQUIRED_REAL = (
    "ANAM_API_KEY",
    "TAVUS_API_KEY",
    "PERSONA_BRAIN_SECRET",
    "PERSONA_TAVUS_CALLBACK_SECRET",
    "PERSONA_PUBLIC_BASE_URL",
    "ANAM_LLM_ID",
)


def create_app() -> FastAPI:
    """Construct the app using current environment settings."""
    mode = os.getenv("PERSONA_MODE", "fake")
    if mode not in ("fake", "real"):
        raise ValueError("PERSONA_MODE must be fake or real")
    shared: dict[str, object] = {
        "personas": PERSONAS,
        "brain": get_brain(os.getenv("PERSONA_BRAIN", "demo")),
        "max_concurrent_sessions": 1,
        "dev_mode": False,
        "log_json": os.getenv("PERSONA_LOG_JSON") == "1",
    }
    if mode == "fake":
        server = PersonaServer(
            **shared,
            public_base_url="http://localhost:8000",
            brain_secret="fake-brain-secret",
            adapters={"anam": FakeProviderAdapter("anam"), "tavus": FakeProviderAdapter("tavus")},
        )
    else:
        missing = [key for key in REQUIRED_REAL if not os.getenv(key)]
        if missing:
            raise ValueError("Missing real-mode environment variables: " + ", ".join(missing))
        server = PersonaServer(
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
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["http://localhost:3000"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/persona-example/config")
    async def config() -> dict[str, str]:
        return {"mode": mode}

    return app


app = create_app()
