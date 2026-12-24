"""Provider request and failure paths not covered by the conformance happy path."""

from __future__ import annotations

from pathlib import Path

import httpx
import pytest
import respx

from ixylor_persona.config import load_personas
from ixylor_persona.models import Session
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.tavus import TavusAdapter

FIXTURES = Path(__file__).parent / "personas"


def test_tavus_pal_without_config_fails() -> None:
    persona = load_personas(FIXTURES)[0]
    persona.providers.tavus = None
    with pytest.raises(ValueError, match="providers.tavus"):
        TavusAdapter("k", "s", "c", "https://host").pal_body(persona)


def test_tavus_pal_omits_optional_tts_model() -> None:
    persona = load_personas(FIXTURES)[0]
    assert persona.providers.tavus is not None
    persona.providers.tavus.tts.model = None
    body = TavusAdapter("k", "s", "c", "https://host").pal_body(persona)
    assert "tts_model_name" not in body["layers"]["tts"]  # type: ignore[index]


def test_tavus_conversation_without_config_fails() -> None:
    persona = load_personas(FIXTURES)[0]
    session = Session("ps_" + "a" * 26, persona, "tavus")
    persona.providers.tavus = None
    with pytest.raises(ValueError, match="providers.tavus"):
        TavusAdapter("k", "s", "c", "https://host").conversation_body(session, persona, "pal")


def test_tavus_conversation_omits_greeting_when_absent() -> None:
    persona = load_personas(FIXTURES)[0]
    persona.greeting = None
    session = Session("ps_" + "a" * 26, persona, "tavus")
    body = TavusAdapter("k", "s", "c", "https://host").conversation_body(session, persona, "pal")
    assert "custom_greeting" not in body


@pytest.mark.asyncio
async def test_tavus_start_requires_pal_id() -> None:
    persona = load_personas(FIXTURES)[0]
    assert persona.providers.tavus is not None
    persona.providers.tavus.pal_id = None
    session = Session("ps_" + "a" * 26, persona, "tavus")
    with pytest.raises(ValueError, match="pal_id"):
        await TavusAdapter("k", "s", "c", "https://host").start(session, persona)


@pytest.mark.asyncio
async def test_tavus_transcript_404_is_none() -> None:
    with respx.mock:
        respx.get("https://tavusapi.com/v2/conversations/c1").mock(return_value=httpx.Response(404))
        assert await TavusAdapter("k", "s", "c", "https://host").fetch_transcript("c1") is None


@pytest.mark.asyncio
async def test_tavus_transcript_parses_final_roles_only() -> None:
    with respx.mock:
        respx.get("https://tavusapi.com/v2/conversations/c1").mock(
            return_value=httpx.Response(
                200,
                json={
                    "events": [
                        {"event_type": "other", "properties": {}},
                        {
                            "event_type": "application.transcription_ready",
                            "properties": {
                                "transcript": [
                                    {"role": "system", "content": "ignored"},
                                    {"role": "user", "content": "hello"},
                                    {"role": "assistant", "content": "hi"},
                                ]
                            },
                        },
                    ]
                },
            )
        )
        turns = await TavusAdapter("k", "s", "c", "https://host").fetch_transcript("c1")
    assert turns and [turn.text for turn in turns] == ["hello", "hi"]


def test_tavus_unclassified_error_is_fatal() -> None:
    assert TavusAdapter("k", "s", "c", "https://host").classify_error(ValueError("x")) == "fatal"


@pytest.mark.asyncio
async def test_tavus_list_active_rejects_invalid_shape() -> None:
    with respx.mock:
        respx.get("https://tavusapi.com/v2/conversations").mock(
            return_value=httpx.Response(200, json={"data": "bad"})
        )
        with pytest.raises(ValueError, match="Incomplete Tavus listing"):
            await TavusAdapter("k", "s", "c", "https://host").list_active()


@pytest.mark.asyncio
async def test_anam_transcript_404_is_none() -> None:
    with respx.mock:
        respx.get("https://api.anam.ai/v1/sessions/a/transcript").mock(
            return_value=httpx.Response(404)
        )
        assert await AnamAdapter("k", "llm").fetch_transcript("a") is None


def test_anam_token_without_config_fails() -> None:
    persona = load_personas(FIXTURES)[0]
    session = Session("ps_" + "a" * 26, persona, "anam")
    persona.providers.anam = None
    with pytest.raises(ValueError, match="providers.anam"):
        AnamAdapter("k", "llm").token_body(session, persona)


def test_anam_unclassified_error_is_fatal() -> None:
    assert AnamAdapter("k", "llm").classify_error(ValueError("x")) == "fatal"


def test_tavus_unmapped_http_status_is_fatal() -> None:
    adapter = TavusAdapter("k", "s", "c", "https://host")
    response = httpx.Response(418, request=httpx.Request("POST", "https://tavusapi.com/v2/x"))
    error = httpx.HTTPStatusError("teapot", request=response.request, response=response)
    assert adapter.classify_error(error) == "fatal"
