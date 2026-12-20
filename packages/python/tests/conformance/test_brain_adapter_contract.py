"""The same stream contract against each installed SDK and the scripted adapter."""

import ast
import importlib
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import anthropic
import httpx
import openai
import pytest
from anthropic.types import RawContentBlockDeltaEvent, RawMessageDeltaEvent
from google.genai import errors, types
from openai.types.chat import ChatCompletionChunk

from ixylor_persona import brains
from ixylor_persona.brains import Finished, LLMError, LLMRequest, TextDelta
from ixylor_persona.brains.testing import FakeLLM

REQUEST = LLMRequest(
    "private prompt",
    tuple(
        {"role": role, "content": text}
        for role, text in [
            ("assistant", "welcome"),
            ("user", "one"),
            ("user", "two"),
            ("assistant", "reply"),
            ("user", "answer"),
        ]
    ),
    "s",
    "g",
)
AZURE = {"deployment": "d", "api_version": "v", "endpoint": "https://example.invalid"}
SDK = {"azure": "openai", "anthropic": "anthropic", "google": "google.genai"}


@pytest.fixture(params=["azure", "anthropic", "google", "fake"])
def provider(request):
    return request.param


def native(provider, event):
    text = event.text if isinstance(event, TextDelta) else None
    reason = event.reason if isinstance(event, Finished) else None
    if provider == "azure":
        choices = (
            []
            if event is None
            else [{"index": 0, "delta": {"content": text}, "finish_reason": reason}]
        )
        return ChatCompletionChunk(
            id="id", model="m", object="chat.completion.chunk", created=1, choices=choices
        )
    if provider == "anthropic":
        if reason:
            return RawMessageDeltaEvent(
                type="message_delta",
                delta={
                    "stop_reason": {"stop": "end_turn", "length": "max_tokens"}.get(reason, reason)
                },
                usage={"output_tokens": 2},
            )
        delta = (
            {"type": "thinking_delta", "thinking": "secret"}
            if text is None
            else {"type": "text_delta", "text": text}
        )
        return RawContentBlockDeltaEvent(type="content_block_delta", index=0, delta=delta)
    if event is None:
        return types.GenerateContentResponse()
    if event == "blocked":
        return types.GenerateContentResponse(
            prompt_feedback=types.GenerateContentResponsePromptFeedback(block_reason="SAFETY")
        )
    parts = [types.Part(text="secret", thought=True), types.Part(text=text)]
    return types.GenerateContentResponse(
        candidates=[
            types.Candidate(
                content=types.Content(parts=parts),
                finish_reason={
                    "stop": "STOP",
                    "length": "MAX_TOKENS",
                    "content_filter": "SAFETY",
                }.get(reason),
            )
        ]
    )


def build(provider, *events):
    if provider == "fake":
        fake = FakeLLM([e for e in events if e is not None])
        return fake, None, fake.closed
    closed = []

    async def source():
        try:
            for event in events:
                if isinstance(event, Exception):
                    raise event
                yield native(provider, event)
        finally:
            closed.append(True)

    stream = source()
    client = MagicMock()
    if provider == "azure":
        upstream = MagicMock()
        upstream.__aiter__.side_effect = lambda: stream
        upstream.close = stream.aclose
        call = client.chat.completions.create = AsyncMock(return_value=upstream)
        model = brains.AzureOpenAIBrain(**AZURE, client=client)
    elif provider == "anthropic":

        @asynccontextmanager
        async def manager():
            try:
                yield stream
            finally:
                await stream.aclose()

        call = client.messages.stream
        call.return_value = manager()
        model = brains.AnthropicBrain(client=client, effort="high")
    else:
        call = client.aio.models.generate_content_stream = AsyncMock(return_value=stream)
        model = brains.GoogleBrain(client=client, model="m")
    return model, call, closed


async def collect(model):
    return [e async for e in model.stream(REQUEST)]


@pytest.mark.parametrize("reason", ["length", "stop"])
async def test_spoken_deltas_and_terminal_event(provider, reason, caplog):
    expected = [TextDelta("one"), TextDelta("two"), Finished(reason)]
    model, _, closed = build(provider, None, expected[0], TextDelta(""), None, *expected[1:])
    assert await collect(model) == expected
    assert closed == [True]
    assert REQUEST.system not in caplog.text


async def test_system_and_roles(provider):
    model, call, _ = build(provider, Finished("stop"))
    await collect(model)
    if provider == "fake":
        assert model.requests == [REQUEST]
        return
    kwargs = call.call_args.kwargs
    if provider == "azure":
        assert kwargs["messages"] == [
            {"role": "system", "content": REQUEST.system},
            *REQUEST.messages,
        ]
        return
    system = REQUEST.system + "\n\nYou opened the conversation by saying: welcome"
    if provider == "anthropic":
        assert kwargs["system"] == system and kwargs["output_config"] == {"effort": "high"}
        assert kwargs["messages"] == [
            {"role": "user", "content": "one\n\ntwo"},
            *REQUEST.messages[-2:],
        ]
    else:
        assert kwargs["config"].system_instruction == system
        assert [(c.role, c.parts[0].text) for c in kwargs["contents"]] == [
            ("user", "one\n\ntwo"),
            ("model", "reply"),
            ("user", "answer"),
        ]


@pytest.mark.parametrize("mid", [True, False])
async def test_policy_outcome(provider, mid):
    prefix = [TextDelta("partial")] if mid else []
    finish = Finished("refusal" if provider == "anthropic" else "content_filter")
    event = finish
    if not mid and provider == "google":
        event = "blocked"
    if not mid and provider == "azure":
        event = openai.BadRequestError(
            "private prompt",
            response=httpx.Response(400, request=httpx.Request("POST", "https://example.invalid")),
            body={"code": "content_filter"},
        )
    model, _, closed = build(provider, *prefix, event)
    assert await collect(model) == [*prefix, finish]
    assert closed == [True]


@pytest.mark.parametrize("failure", ["connect", "timeout", 503, 429, 401])
async def test_sanitized_errors(provider, failure, caplog):
    request = httpx.Request("POST", "https://example.invalid")
    secret = "private prompt key-xyz"
    status = failure if isinstance(failure, int) else None
    kind = "timeout" if failure == "timeout" else "error"
    if provider == "fake":
        exc = LLMError(kind, status)
    elif provider == "google":
        exc = (
            errors.APIError(status, {"message": secret})
            if status
            else (httpx.ConnectError if failure == "connect" else httpx.ReadTimeout)(secret)
        )
    else:
        sdk = openai if provider == "azure" else anthropic
        exc = (
            sdk.APIStatusError(secret, response=httpx.Response(status, request=request), body={})
            if status
            else (sdk.APIConnectionError if failure == "connect" else sdk.APITimeoutError)(
                request=request
            )
        )
    model, _, closed = build(provider, exc)
    with pytest.raises(LLMError) as caught:
        await collect(model)
    assert (caught.value.kind, caught.value.status) == (kind, status)
    assert closed == [True]
    if provider != "fake":
        assert caught.value.__cause__ is exc
    for private in (REQUEST.system, "key-xyz"):
        assert private not in str(caught.value) + caplog.text


async def test_aclose_midstream(provider):
    model, _, closed = build(provider, TextDelta("one"), TextDelta("two"))
    stream = model.stream(REQUEST)
    assert await anext(stream) == TextDelta("one")
    await stream.aclose()
    assert closed == [True]


def construct(name):
    if name == "azure":
        return brains.AzureOpenAIBrain(**AZURE, api_key="key")
    if name == "google":
        return brains.GoogleBrain(model="m")
    return brains.AnthropicBrain()


@pytest.mark.parametrize("name", SDK)
def test_missing_extra_only_at_construction(name, monkeypatch):
    monkeypatch.setitem(sys.modules, SDK[name], None)
    # Force a fresh import with all optional SDKs unavailable, even when another
    # test has already loaded the adapter modules.
    monkeypatch.delattr(sys.modules["ixylor_persona"], "brains")
    with patch.dict(sys.modules):
        for module in tuple(sys.modules):
            if module == "ixylor_persona.brains" or module.startswith("ixylor_persona.brains."):
                del sys.modules[module]
        for sdk in SDK.values():
            sys.modules[sdk] = None
        assert importlib.import_module("ixylor_persona.brains").FallbackBrain
    with pytest.raises(ImportError, match=rf"pip install 'ixylor-persona\[{name}\]'"):
        construct(name)


@pytest.mark.parametrize(
    ("name", "target"),
    [
        ("azure", "openai.AsyncAzureOpenAI"),
        ("anthropic", "anthropic.AsyncAnthropic"),
        ("google", "google.genai.Client"),
    ],
)
def test_disable_sdk_retries(name, target):
    with patch(target) as init:
        construct(name)
        options = init.call_args.kwargs
        if name == "google":
            assert options["http_options"].retry_options.attempts == 1
        else:
            assert options["max_retries"] == 0


def test_azure_auth_exclusive():
    for kwargs in ({}, {"api_key": "key", "azure_ad_token_provider": lambda: "token"}):
        with pytest.raises(ValueError, match="exactly one"):
            brains.AzureOpenAIBrain(**AZURE, **kwargs)


def test_liftable_import_boundary():
    for path in Path(brains.__file__).parent.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                assert all(n.name.split(".")[0] != "ixylor_persona" for n in node.names)
            elif isinstance(node, ast.ImportFrom):
                assert node.level <= 1
                if (node.module or "").split(".")[0] == "ixylor_persona":
                    assert node.module == "ixylor_persona.models" and [
                        n.name for n in node.names
                    ] == ["BrainContext"]
