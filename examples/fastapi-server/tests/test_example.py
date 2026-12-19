"""Example startup and offline behavior."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from ixylor_persona.models import BrainContext

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import create_app
from brains import demo_brain

from ixylor_persona.config import load_personas


def test_fake_mode_creates_and_ends_session(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_MODE", "fake")
    with TestClient(create_app()) as client:
        created = client.post("/persona/sessions", json={"persona": "demo"})
        assert created.status_code == 200
        sid = created.json()["session_id"]
        client.headers["Authorization"] = f"Bearer {created.json()['client_token']}"
        assert client.post(f"/persona/sessions/{sid}/end").status_code == 200
        assert client.get(f"/persona/sessions/{sid}").json()["status"] == "ended"


def test_manual_switch_can_return_after_automatic_failover(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_MODE", "fake")
    with TestClient(create_app()) as client:
        grant = client.post("/persona/sessions", json={"persona": "demo"}).json()
        sid = grant["session_id"]
        client.headers["Authorization"] = f"Bearer {grant['client_token']}"
        automatic = client.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "anam", "reason": "simulated_failure"},
        )
        assert automatic.status_code == 200
        manual = client.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": "tavus", "reason": "manual"},
        )
        assert manual.status_code == 200
        assert manual.json()["provider"] == "anam"
        assert client.post(f"/persona/sessions/{sid}/end").status_code == 200


def test_real_mode_lists_missing_variables(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_MODE", "real")
    for key in (
        "ANAM_API_KEY",
        "TAVUS_API_KEY",
        "PERSONA_BRAIN_SECRET",
        "PERSONA_TAVUS_CALLBACK_SECRET",
        "PERSONA_PUBLIC_BASE_URL",
        "ANAM_LLM_ID",
    ):
        monkeypatch.delenv(key, raising=False)
    with pytest.raises(ValueError, match="ANAM_API_KEY.*TAVUS_API_KEY.*ANAM_LLM_ID"):
        create_app()


@pytest.mark.asyncio
async def test_demo_brain_streams_and_stops_on_cancellation() -> None:
    persona = load_personas(Path(__file__).resolve().parents[1] / "personas")[0]
    context = BrainContext(persona, "ps_test", [{"role": "user", "content": "banana"}], {}, "anam")
    chunks = []
    async for chunk in demo_brain(context):
        chunks.append(chunk)
        if len(chunks) == 4:
            context.cancelled.set()
    assert "banana" in "".join(chunks)
    assert len(chunks) == 4
