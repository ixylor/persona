"""Brain cancellation and provider setup."""

import argparse
import json
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
import respx
from fastapi import Request
from starlette.responses import StreamingResponse

from ixylor_persona.brain import handle_brain
from ixylor_persona.cli import setup
from ixylor_persona.config import load_personas
from ixylor_persona.models import BrainContext, Session
from ixylor_persona.store import InMemoryStore

FIXTURES = Path(__file__).parent / "personas"
ANAM_LLMS = "https://api.anam.ai/v1/llms"
TAVUS_PALS = "https://tavusapi.com/v2/pals"
HEALTH = "https://host/persona/health"
pytestmark = pytest.mark.usefixtures("setup_dns")


def unset_pal(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make the fixture require PAL creation."""
    personas = load_personas(FIXTURES)
    assert personas[0].providers.tavus is not None
    personas[0].providers.tavus.pal_id = None
    monkeypatch.setattr(
        "ixylor_persona.cli._read_personas", lambda _, resolve: [resolve(p) for p in personas]
    )


@pytest.mark.asyncio
async def test_closing_brain_stream_cancels_and_records_partial() -> None:
    persona = load_personas(FIXTURES)[0]
    sid = "ps_" + "a" * 26
    store = InMemoryStore()
    await store.create(Session(sid, persona, "anam"))
    contexts: list[BrainContext] = []
    closed: list[bool] = []

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        contexts.append(ctx)
        try:
            yield "partial"
            yield " more"
        finally:
            closed.append(True)

    payload = (
        b'{"model":"m","stream":true,"messages":[{"role":"system","content":"[[psdk:'
        + sid.encode()
        + b']]"},{"role":"user","content":"hi"}]}'
    )
    sent = False

    async def receive() -> dict[str, object]:
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": payload, "more_body": False}
        return {"type": "http.request", "body": b"", "more_body": False}

    request = Request({"type": "http", "method": "POST", "path": "/", "headers": []}, receive)
    response = await handle_brain(request, store, brain)
    assert isinstance(response, StreamingResponse)
    iterator = response.body_iterator
    await anext(iterator)
    assert "partial" in await anext(iterator)
    await iterator.aclose()
    assert contexts[0].cancelled.is_set()
    assert closed == [True]
    session = await store.get(sid)
    assert session and session.history[-1].interrupted and session.history[-1].text == "partial"


@pytest.mark.asyncio
async def test_setup_dry_run_masks_secrets(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "topsecret")
    unset_pal(monkeypatch)
    args = argparse.Namespace(
        personas=FIXTURES, public_base_url="https://host", prefix="/persona", dry_run=True
    )
    await setup(args)
    output = capsys.readouterr().out
    assert "topsecret" not in output and '"secret": "***"' in output
    assert '"api_key": "***"' in output


@pytest.mark.asyncio
@pytest.mark.parametrize("replace", [False, True])
async def test_setup_calls_provider_endpoints(
    monkeypatch: pytest.MonkeyPatch, replace: bool
) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")
    monkeypatch.setenv("ANAM_API_KEY", "ak")
    monkeypatch.setenv("TAVUS_API_KEY", "tk")
    monkeypatch.delenv("ANAM_LLM_ID", raising=False)
    monkeypatch.delenv("TAVUS_PAL_ID", raising=False)
    unset_pal(monkeypatch)
    args = argparse.Namespace(
        personas=FIXTURES,
        public_base_url="https://host",
        prefix="/persona",
        dry_run=False,
        replace=replace,
    )
    with respx.mock:
        respx.get(HEALTH).respond(json={"ok": True})
        anam = respx.post("https://api.anam.ai/v1/llms").mock(
            return_value=httpx.Response(200, json={"id": "llm"})
        )
        tavus = respx.post("https://tavusapi.com/v2/pals").mock(
            return_value=httpx.Response(200, json={"pal_id": "pal"})
        )
        await setup(args)
        assert anam.call_count == 1 and tavus.call_count == 1
        assert anam.calls[0].request.headers["authorization"] == "Bearer ak"
        assert tavus.calls[0].request.headers["x-api-key"] == "tk"


@pytest.fixture
def replace_args(monkeypatch: pytest.MonkeyPatch) -> argparse.Namespace:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "brain-secret")
    monkeypatch.setenv("ANAM_API_KEY", "anam-key")
    monkeypatch.setenv("TAVUS_API_KEY", "tavus-key")
    monkeypatch.setenv("ANAM_LLM_ID", "llm-old")
    monkeypatch.setenv("TAVUS_PAL_ID", "deployment-old")
    return argparse.Namespace(
        personas=FIXTURES,
        public_base_url="https://host",
        prefix="/persona",
        dry_run=False,
        replace=True,
    )


def mock_owned_resources() -> None:
    respx.get(f"{ANAM_LLMS}/llm-old").respond(
        json={"modelName": "ixylor-persona-brain", "urls": [{"url": "https://host/persona/brain"}]}
    )
    for pal_id in ("p1", "deployment-old"):
        respx.get(f"{TAVUS_PALS}/{pal_id}").respond(
            json={
                "layers": {
                    "llm": {
                        "model": "ixylor-persona-brain",
                        "base_url": "https://host/persona/brain/v1",
                    }
                }
            }
        )


@pytest.mark.asyncio
@respx.mock
async def test_setup_replace_updates_existing_ids(
    replace_args: argparse.Namespace, capsys: pytest.CaptureFixture[str]
) -> None:
    respx.get(HEALTH).respond(json={"ok": True})
    mock_owned_resources()
    anam = respx.put(f"{ANAM_LLMS}/llm-old").respond(204)
    tavus = respx.patch(f"{TAVUS_PALS}/p1").respond(204)
    deployment = respx.patch(f"{TAVUS_PALS}/deployment-old").respond(204)

    await setup(replace_args)

    assert anam.call_count == tavus.call_count == deployment.call_count == 1
    assert json.loads(anam.calls.last.request.content) == {
        "displayName": "Ixylor Persona Brain",
        "llmFormat": "openai",
        "urls": [{"url": "https://host/persona/brain"}],
        "modelName": "ixylor-persona-brain",
        "secret": "brain-secret",
    }
    assert json.loads(tavus.calls.last.request.content) == [
        {"op": "replace", "path": "/pal_name", "value": "coach"},
        {"op": "replace", "path": "/pipeline_mode", "value": "full"},
        {
            "op": "replace",
            "path": "/system_prompt",
            "value": "You are a voice avatar. Replies are generated externally.",
        },
        {"op": "replace", "path": "/default_face_id", "value": "f1"},
        {
            "op": "replace",
            "path": "/layers",
            "value": {
                "llm": {
                    "model": "ixylor-persona-brain",
                    "base_url": "https://host/persona/brain/v1",
                    "api_key": "brain-secret",
                    "speculative_inference": False,
                },
                "tts": {
                    "tts_engine": "cartesia",
                    "external_voice_id": "v2",
                    "tts_model_name": "sonic-3",
                },
                "perception": {"perception_model": "off"},
                "conversational_flow": {"turn_taking_patience": "medium"},
            },
        },
    ]
    output = capsys.readouterr().out
    assert "ANAM_LLM_ID=llm-old updated\n" in output
    assert "coach PAL_ID=p1 updated\n" in output
    assert "brain-secret" not in output


@pytest.mark.asyncio
@respx.mock
async def test_setup_replace_creates_after_update_404(
    replace_args: argparse.Namespace, capsys: pytest.CaptureFixture[str]
) -> None:
    respx.get(HEALTH).respond(json={"ok": True})
    mock_owned_resources()
    respx.put(f"{ANAM_LLMS}/llm-old").respond(404)
    respx.post(ANAM_LLMS).respond(201, json={"id": "llm-new"})
    respx.patch(f"{TAVUS_PALS}/p1").respond(404)
    respx.patch(f"{TAVUS_PALS}/deployment-old").respond(404)
    respx.post(TAVUS_PALS).respond(201, json={"pal_id": "pal-new"})

    await setup(replace_args)

    assert [(call.request.method, str(call.request.url)) for call in respx.calls] == [
        ("GET", HEALTH),
        ("GET", f"{ANAM_LLMS}/llm-old"),
        ("PUT", f"{ANAM_LLMS}/llm-old"),
        ("POST", ANAM_LLMS),
        ("GET", f"{TAVUS_PALS}/p1"),
        ("PATCH", f"{TAVUS_PALS}/p1"),
        ("POST", TAVUS_PALS),
        ("GET", f"{TAVUS_PALS}/deployment-old"),
        ("PATCH", f"{TAVUS_PALS}/deployment-old"),
        ("POST", TAVUS_PALS),
    ]
    output = capsys.readouterr().out
    assert "ANAM_LLM_ID=llm-new\n" in output
    assert "coach PAL_ID=pal-new\n" in output


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["anam", "tavus"])
@pytest.mark.parametrize("status", [307, 500])
@respx.mock
async def test_setup_replace_surfaces_other_errors_without_leaking_secrets(
    replace_args: argparse.Namespace, capsys: pytest.CaptureFixture[str], provider: str, status: int
) -> None:
    respx.get(HEALTH).respond(json={"ok": True})
    mock_owned_resources()
    error = httpx.Response(
        status,
        headers={"Location": "https://provider.example/brain-secret"},
        json={"error": "brain-secret, anam-key, tavus-key"},
    )
    respx.put(f"{ANAM_LLMS}/llm-old").mock(
        return_value=error if provider == "anam" else httpx.Response(204)
    )
    if provider == "tavus":
        respx.patch(f"{TAVUS_PALS}/p1").mock(return_value=error)

    with pytest.raises(httpx.HTTPStatusError) as raised:
        await setup(replace_args)

    assert raised.value.response.status_code == status
    output = capsys.readouterr()
    for secret in ("brain-secret", "anam-key", "tavus-key"):
        assert secret not in str(raised.value) + output.out + output.err


@pytest.mark.asyncio
@respx.mock
async def test_setup_replace_omits_credentials_from_request_errors(
    replace_args: argparse.Namespace,
) -> None:
    respx.get(HEALTH).respond(json={"ok": True})
    mock_owned_resources()
    respx.put(f"{ANAM_LLMS}/llm-old").mock(
        side_effect=httpx.LocalProtocolError("Illegal header value: Bearer anam-key")
    )

    with pytest.raises(httpx.LocalProtocolError, match="PUT provider resource failed") as raised:
        await setup(replace_args)

    assert "anam-key" not in str(raised.value)


@pytest.mark.asyncio
@respx.mock
async def test_setup_replace_dry_run_masks_update_secrets(
    replace_args: argparse.Namespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    personas = load_personas(FIXTURES)
    tavus = personas[0].providers.tavus
    assert tavus is not None
    tavus.tts.api_key_env = "PRIVATE_TTS_KEY"
    monkeypatch.setenv("PRIVATE_TTS_KEY", "private-voice-key")
    monkeypatch.setattr(
        "ixylor_persona.cli._read_personas", lambda _, resolve: [resolve(p) for p in personas]
    )
    replace_args.dry_run = True

    await setup(replace_args)

    assert not respx.calls
    output = capsys.readouterr().out
    lines = output.splitlines()
    put = f"PUT {ANAM_LLMS}/llm-old "
    patch = f"PATCH {TAVUS_PALS}/p1 "
    llm = json.loads(next(line[len(put) :] for line in lines if line.startswith(put)))
    assert llm["secret"] == "***"
    ops = json.loads(next(line[len(patch) :] for line in lines if line.startswith(patch)))
    layers = next(op["value"] for op in ops if op["path"] == "/layers")
    assert layers["llm"]["api_key"] == layers["tts"]["api_key"] == "***"
    for secret in ("brain-secret", "private-voice-key", "anam-key", "tavus-key"):
        assert secret not in output
