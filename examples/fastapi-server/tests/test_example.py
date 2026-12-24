"""Example startup and offline behavior."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
import respx
from fastapi.testclient import TestClient
from ixylor_persona.models import BrainContext

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
with patch.dict(os.environ, {"PERSONA_MODE": "fake"}):
    from app import REQUIRED_REAL, _RateLimit, create_app
from brains import demo_brain
from ixylor_persona.config import load_personas

FAKE = {"X-Demo-Expected-Mode": "fake"}


def test_fake_mode_creates_and_ends_session(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_MODE", "fake")
    with TestClient(create_app()) as client:
        created = client.post(
            "/persona/sessions", json={"persona": "demo"}, headers=FAKE
        )
        assert created.status_code == 200
        sid = created.json()["session_id"]
        client.headers["Authorization"] = f"Bearer {created.json()['client_token']}"
        assert client.post(f"/persona/sessions/{sid}/end").status_code == 200
        assert client.get(f"/persona/sessions/{sid}").json()["status"] == "ended"


def test_manual_switch_can_return_after_automatic_failover(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PERSONA_MODE", "fake")
    with TestClient(create_app()) as client:
        grant = client.post(
            "/persona/sessions", json={"persona": "demo"}, headers=FAKE
        ).json()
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


def test_default_real_mode_lists_missing_variables(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("PERSONA_MODE", raising=False)
    for key in REQUIRED_REAL:
        monkeypatch.delenv(key, raising=False)
    with pytest.raises(
        ValueError,
        match="ANAM_API_KEY.*TAVUS_API_KEY.*TAVUS_PAL_ID.*PERSONA_DEMO_ACCESS_KEY",
    ):
        create_app()


@pytest.mark.asyncio
async def test_demo_brain_streams_and_stops_on_cancellation() -> None:
    persona = load_personas(Path(__file__).resolve().parents[1] / "personas")[0]
    context = BrainContext(
        persona, "ps_test", [{"role": "user", "content": "banana"}], {}, "anam"
    )
    chunks = []
    async for chunk in demo_brain(context):
        chunks.append(chunk)
        if len(chunks) == 4:
            context.cancelled.set()
    assert "banana" in "".join(chunks)
    assert len(chunks) == 4


def _real_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_MODE", "real")
    for key in REQUIRED_REAL:
        monkeypatch.setenv(key, "test-value")
    monkeypatch.setenv("PERSONA_PUBLIC_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("PERSONA_DEMO_ACCESS_KEY", "open-sesame")
    monkeypatch.setenv("TAVUS_PAL_ID", "pal_from_env")


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"X-Demo-Expected-Mode": "real"},
        {"X-Demo-Expected-Mode": "real", "X-Demo-Access-Key": "wrong"},
        {"X-Demo-Expected-Mode": "fake", "X-Demo-Access-Key": "open-sesame"},
    ],
)
def test_real_mode_refuses_sessions_without_the_access_key_and_mode(
    monkeypatch: pytest.MonkeyPatch, headers: dict[str, str]
) -> None:
    _real_env(monkeypatch)
    app = create_app()
    with respx.mock:
        respx.get("https://api.anam.ai/v1/sessions").respond(200, json={"data": []})
        respx.get("https://tavusapi.com/v2/conversations").respond(
            200, json={"data": []}
        )
        with TestClient(app) as client:
            response = client.post(
                "/persona/sessions", json={"persona": "demo"}, headers=headers
            )
    assert response.status_code == 401


def test_example_supports_deployment_pal_on_current_and_standalone_sdk(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app import _personas

    _real_env(monkeypatch)
    (persona,) = _personas("real")
    assert persona.providers.tavus is not None
    assert persona.providers.tavus.pal_id is None

    monkeypatch.setattr("app.env_settings", dict)
    (legacy,) = _personas("real")
    assert legacy.providers.tavus is not None
    assert legacy.providers.tavus.pal_id == "pal_from_env"


def test_example_persona_ships_no_account_specific_pal() -> None:
    persona = load_personas(Path(__file__).resolve().parents[1] / "personas")[0]
    assert (
        persona.providers.tavus is not None and persona.providers.tavus.pal_id is None
    )


def test_session_creation_is_rate_limited(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_MODE", "fake")
    with TestClient(create_app()) as client:
        for _ in range(5):
            grant = client.post(
                "/persona/sessions", json={"persona": "demo"}, headers=FAKE
            )
            assert grant.status_code == 200
            token = {"Authorization": f"Bearer {grant.json()['client_token']}"}
            client.post(
                f"/persona/sessions/{grant.json()['session_id']}/end", headers=token
            )
        refused = client.post(
            "/persona/sessions", json={"persona": "demo"}, headers=FAKE
        )
    assert refused.status_code == 429
    assert refused.json()["detail"] == {"error": "rate_limited"}


def test_rate_limit_window_slides() -> None:
    limit = _RateLimit(2, 10.0)
    assert limit.allow("a", 0.0) and limit.allow("a", 1.0)
    assert not limit.allow("a", 2.0)
    assert limit.allow("b", 2.0)
    assert limit.allow("a", 11.5)


def test_fake_provider_reply_passes_the_push_to_talk_gate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from ixylor_persona.brain import ptt_text_hash

    monkeypatch.setenv("PERSONA_MODE", "fake")
    with TestClient(create_app()) as client:
        grant = client.post(
            "/persona/sessions",
            json={"persona": "demo", "input_mode": "push_to_talk"},
            headers=FAKE,
        ).json()
        sid = grant["session_id"]
        client.headers["Authorization"] = f"Bearer {grant['client_token']}"
        respond = f"/persona-example/fake-provider/{sid}/respond"
        # The provider heard words during a hold: no commit, so no answer.
        assert client.post(respond, json={"text": "hello"}).json() == {"text": ""}
        client.post(
            f"/persona/sessions/{sid}/turn",
            json={
                "action": "commit",
                "turn_id": "t1",
                "text_sha256": ptt_text_hash("hello"),
            },
        )
        answer = client.post(respond, json={"text": "hello"}).json()["text"]
        assert answer.startswith('You said: "hello".')
        client.post(f"/persona/sessions/{sid}/end")


def test_fake_provider_reply_follows_the_live_attempt_after_a_switch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PERSONA_MODE", "fake")
    with TestClient(create_app()) as client:
        grant = client.post(
            "/persona/sessions", json={"persona": "demo"}, headers=FAKE
        ).json()
        sid = grant["session_id"]
        client.headers["Authorization"] = f"Bearer {grant['client_token']}"
        switched = client.post(
            f"/persona/sessions/{sid}/failover",
            json={"from_provider": grant["provider"], "reason": "manual"},
        )
        assert switched.status_code == 200
        respond = f"/persona-example/fake-provider/{sid}/respond"
        answer = client.post(respond, json={"text": "hello"}).json()["text"]
        assert answer.startswith('You said: "hello".')
        client.post(f"/persona/sessions/{sid}/end")


def test_brain_order_overrides_demo(monkeypatch: pytest.MonkeyPatch) -> None:
    from ixylor_persona.brains import TextDelta
    from ixylor_persona.brains.testing import FakeLLM

    monkeypatch.setenv("PERSONA_MODE", "fake")
    monkeypatch.setenv("PERSONA_BRAIN", "demo")
    monkeypatch.setenv("PERSONA_BRAIN_ORDER", "anthropic")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "fixture")
    monkeypatch.setenv("PERSONA_FAKE_PAID_LLM", "1")
    monkeypatch.setenv("PERSONA_DEMO_ACCESS_KEY", "test-access")
    model = FakeLLM([TextDelta("configured response")])
    with patch(
        "ixylor_persona.server.brains_from_env", return_value={"anthropic": model}
    ):
        app = create_app()
    with TestClient(app) as client:
        assert (
            client.post(
                "/persona/sessions", json={"persona": "demo"}, headers=FAKE
            ).status_code
            == 401
        )
        access = {"X-Demo-Access-Key": "test-access"}
        grant = client.post(
            "/persona/sessions", json={"persona": "demo"}, headers={**FAKE, **access}
        ).json()
        sid = grant["session_id"]
        client.headers["Authorization"] = f"Bearer {grant['client_token']}"
        try:
            assert (
                client.post(
                    f"/persona-example/fake-provider/{sid}/respond",
                    json={"text": "hello"},
                ).status_code
                == 401
            )
            assert (
                client.post(
                    "/persona/brain/chat/completions",
                    json={},
                    headers={"Authorization": "Bearer fake-brain-secret"},
                ).status_code
                == 401
            )
            response = client.post(
                f"/persona-example/fake-provider/{sid}/respond",
                json={"text": "hello"},
                headers=access,
            )
            assert response.json() == {"text": "configured response"}
        finally:
            client.post(f"/persona/sessions/{sid}/end")
    assert model.closed == [True]


def test_fake_mode_ignores_configured_paid_models_without_opt_in(monkeypatch) -> None:
    monkeypatch.setenv("PERSONA_MODE", "fake")
    monkeypatch.setenv("PERSONA_BRAIN_ORDER", "anthropic")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "fixture")
    with patch("ixylor_persona.server.brains_from_env") as paid_models:
        app = create_app()
    paid_models.assert_not_called()
    with TestClient(app) as client:
        grant = client.post(
            "/persona/sessions", json={"persona": "demo"}, headers=FAKE
        ).json()
        sid = grant["session_id"]
        response = client.post(
            f"/persona-example/fake-provider/{sid}/respond", json={"text": "hi"}
        )
        assert response.json()["text"].startswith('You said: "hi".')


@pytest.mark.parametrize(
    ("path", "body", "status"),
    [
        (
            "/persona-example/fake-provider/ps_1/respond",
            {"text": "private" * 15_000},
            422,
        ),
        ("/persona/sessions", {"input_mode": "private" * 15_000}, 413),
    ],
)
def test_invalid_input_is_rejected_without_echo(
    monkeypatch: pytest.MonkeyPatch, path: str, body: dict[str, str], status: int
) -> None:
    monkeypatch.setenv("PERSONA_MODE", "fake")
    with TestClient(create_app()) as client:
        response = client.post(path, json=body, headers=FAKE)
    assert response.status_code == status
    assert len(response.content) < 512 and "private" not in response.text
