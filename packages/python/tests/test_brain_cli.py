"""Brain cancellation and provider setup."""

import argparse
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
async def test_setup_calls_provider_endpoints(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "secret")
    monkeypatch.setenv("ANAM_API_KEY", "ak")
    monkeypatch.setenv("TAVUS_API_KEY", "tk")
    monkeypatch.delenv("ANAM_LLM_ID", raising=False)
    unset_pal(monkeypatch)
    args = argparse.Namespace(
        personas=FIXTURES, public_base_url="https://host", prefix="/persona", dry_run=False
    )
    with respx.mock:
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
