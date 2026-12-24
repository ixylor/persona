"""Brain policy and generation lifetime through the ASGI routes."""

import asyncio
import logging
import uuid
from unittest.mock import patch

import pytest
from test_review_highs import (
    BRAIN_AUTH,
    FIXTURES,
    Provider,
    bearer,
    brain_body,
    build,
    create,
    http,
)

from ixylor_persona import PersonaServer, load_personas
from ixylor_persona.brains import TextDelta, brains_from_env
from ixylor_persona.brains.testing import FakeLLM
from ixylor_persona.models import PerceptionItem

URL = "/persona/brain/chat/completions"


async def post(c, sid, text="Hi"):
    return await c.post(URL, json=brain_body(sid, text), headers=BRAIN_AUTH)


async def end(c, sid, token):
    assert (await c.post(f"/persona/sessions/{sid}/end", headers=bearer(token))).is_success


@pytest.mark.parametrize(
    ("provider", "enabled"), [("tavus", True), ("tavus", False), ("anam", True)]
)
async def test_generation_context_and_perception(provider, enabled, caplog):
    seen = []

    async def brain(ctx):
        seen.append(ctx)
        yield "reply"

    app, server, _, _ = build(order=[provider], brain=brain)
    server.personas["coach"].input.perception_to_brain = enabled
    raw = "<user_appearance>hidden</user_appearance>Hi<camera_timeline>one\ntwo</camera_timeline>"
    async with http(app) as c:
        sid, token = await create(c)
        await post(c, sid, raw)
        await post(c, sid, raw)
        await post(c, sid, "next")
        session = await server.store.get(sid)
        await end(c, sid, token)
    first, second = seen
    assert uuid.UUID(hex=first.generation_id).version == 4
    assert first.generation_id != second.generation_id and first.attempt == 1
    assert first.remaining_first_token_seconds() is None
    assert first.auth is None
    assert first.perception == (
        (PerceptionItem("user_appearance", "hidden"), PerceptionItem("camera_timeline", "one\ntwo"))
        if enabled and provider == "tavus"
        else None
    )
    if provider == "tavus":
        assert first.messages[-1]["content"] == "Hi"
        assert "hidden" not in str(session.history) + caplog.text


async def test_joined_retries_share_generation_id(caplog):
    caplog.set_level(logging.INFO, "ixylor_persona.brain")
    gate = asyncio.Event()
    started = asyncio.Event()
    ids = []

    async def brain(ctx):
        ids.append(ctx.generation_id)
        started.set()
        await gate.wait()
        yield "shared"

    app, _, _, _ = build(order=["tavus"], brain=brain)
    async with http(app) as c:
        sid, token = await create(c)
        first = asyncio.create_task(post(c, sid))
        await started.wait()
        retry = asyncio.create_task(post(c, sid))
        try:
            async with asyncio.timeout(1):
                while "brain.turn.retry_joined" not in caplog.messages:
                    await asyncio.sleep(0)
        finally:
            gate.set()
            results = await asyncio.gather(first, retry)
            await end(c, sid, token)
    assert all("shared" in r.text for r in results)
    assert ids == [
        next(r.generation_id for r in caplog.records if r.message == "brain.turn.retry_joined")
    ]


async def test_cancel_event_precedes_task_cancellation():
    started = asyncio.Event()
    seen = []

    async def brain(ctx):
        started.set()
        try:
            await asyncio.Event().wait()
            yield "never"
        finally:
            seen.append(ctx.cancelled.is_set())

    app, _, _, tavus = build(order=["tavus"], brain=brain)
    async with http(app) as c:
        sid, token = await create(c)
        call = asyncio.create_task(post(c, sid))
        await started.wait()
        await end(c, sid, token)
        await call
    assert seen == [True] and tavus.stopped == ["c1"]


@pytest.mark.parametrize("phase", ["first_token", "idle"])
async def test_server_deadline_independent_of_keepalive(phase, caplog):
    remaining = []

    async def brain(ctx):
        remaining.append(ctx.remaining_first_token_seconds())
        yield "" if phase == "first_token" else "start"
        await asyncio.Event().wait()

    app, server, _, _ = build(
        order=["tavus"],
        brain=brain,
        brain_first_token_timeout_seconds=0.04,
        brain_idle_timeout_seconds=0.04,
        brain_keepalive_seconds=0.002,
    )
    async with http(app) as c:
        sid, token = await create(c)
        async with asyncio.timeout(1):
            response = await post(c, sid)
        session = await server.store.get(sid)
        await end(c, sid, token)
    assert 0 < remaining[0] <= 0.04
    assert ": keepalive" in response.text and "[DONE]" in response.text
    failure = next(r for r in caplog.records if r.message == "brain.error")
    assert failure.error_class == "TimeoutError" and failure.reason == phase
    if phase == "idle":
        assert session.history[-1].interrupted


async def test_persona_chain_and_exhausted_turn(caplog):
    persona = load_personas(FIXTURES)[0].model_dump()
    persona["brain"] = {"order": ["b"], "exhausted_line": "persona line"}
    a, b = FakeLLM([TextDelta("unused")]), FakeLLM([])
    app, server, _, _ = build(
        personas=[persona], brain=None, brains={"a": a, "b": b}, brain_order=["a"]
    )
    async with http(app) as c:
        sid, token = await create(c)
        response = await post(c, sid)
        session = await server.store.get(sid)
        await end(c, sid, token)
    assert not a.requests and len(b.requests) == 1
    assert "persona line" in response.text and "[DONE]" in response.text
    assert session.history[-1].interrupted
    assert any(getattr(r, "error_class", None) == "BrainExhaustedError" for r in caplog.records)


@pytest.mark.parametrize("order", [[], ["a", "a"], ["bad name"], ["a"] * 6, ["UPPER"]])
def test_persona_invalid_order(order):
    persona = load_personas(FIXTURES)[0].model_dump()
    persona["brain"] = {"order": order}
    with pytest.raises(ValueError, match="brain.order"):
        build(personas=[persona])


@pytest.mark.parametrize("kwargs", [{}, {"brain": None, "brains": {"a": FakeLLM()}}])
def test_unavailable_persona_model(kwargs):
    _, server, _, _ = build(**kwargs)
    persona = load_personas(FIXTURES)[0].model_dump()
    persona["brain"] = {"order": ["missing"]}
    with pytest.raises(ValueError, match="coach.*missing"):
        server.set_persona(persona)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"brain": None},
        {"brains": {}},
        {"brain_idle_timeout_seconds": 0},
        {"brain_first_token_timeout_seconds": -1},
    ],
)
def test_server_brain_validation(kwargs):
    with pytest.raises(ValueError, match="brain"):
        build(**kwargs)


def env_server(**kwargs):
    return PersonaServer.from_env(
        personas=FIXTURES,
        public_base_url="https://host",
        brain_secret="secret",
        adapters={n: Provider(n) for n in ("anam", "tavus")},
        **kwargs,
    )


def test_env_precedence(monkeypatch):
    monkeypatch.setenv("PERSONA_BRAIN_ORDER", " my , azure ")
    monkeypatch.setenv("PERSONA_BRAIN_EXHAUSTED_LINE", "")
    monkeypatch.setenv("PERSONA_BRAIN_IDLE_TIMEOUT_SECONDS", "2")
    monkeypatch.setenv("PERSONA_BRAIN_FIRST_TOKEN_TIMEOUT_SECONDS", "4")
    models = {n: FakeLLM() for n in ("my", "google", "azure", "anthropic", "other")}
    server = env_server(brains=models)
    assert server._brain._order == ("my", "azure") and server._brain._line == ""
    assert (server._brain_idle, server._brain_first) == (2, 4)
    monkeypatch.setenv("PERSONA_BRAIN_ORDER", "bad,,")
    server = env_server(
        brains=models,
        brain_order=None,
        brain_options={"exhausted_line": "custom"},
        brain_idle_timeout_seconds=None,
    )
    assert server._brain._order == ("azure", "anthropic", "google", "my", "other")
    assert server._brain._line == "custom" and server._brain_idle is None
    assert env_server(brain=server._brain)._brain is server._brain
    with pytest.raises(ValueError, match="empty entry"):
        env_server()


def test_env_registry_and_missing_keys(monkeypatch):
    monkeypatch.setenv("PERSONA_BRAIN_ORDER", "anthropic")
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    with pytest.raises(ValueError, match="ANTHROPIC_API_KEY"):
        env_server()
    monkeypatch.setenv("ANTHROPIC_API_KEY", "key")
    with patch("anthropic.AsyncAnthropic") as init:
        assert env_server()._brain._order == ("anthropic",)
        assert init.call_args.kwargs["api_key"] == "key"


def test_registry_credential_paths():
    env = {
        "AZURE_OPENAI_" + n: "value" for n in ("ENDPOINT", "DEPLOYMENT", "API_VERSION", "API_KEY")
    }
    env.update(
        ANTHROPIC_API_KEY="key",
        PERSONA_ANTHROPIC_MODEL="model",
        PERSONA_ANTHROPIC_EFFORT="max",
        PERSONA_GOOGLE_MODEL="gemini",
    )
    with (
        patch("openai.AsyncAzureOpenAI"),
        patch("anthropic.AsyncAnthropic"),
        patch("google.genai.Client") as google,
    ):
        assert list(brains_from_env(env)) == ["azure", "anthropic"]
        for key in ("GEMINI_API_KEY", "GOOGLE_API_KEY"):
            assert list(brains_from_env({**env, key: "key"})) == ["azure", "anthropic", "google"]
            assert google.call_args.kwargs["api_key"] == "key"
        env.update(
            GOOGLE_GENAI_USE_VERTEXAI="true", GOOGLE_CLOUD_PROJECT="p", GOOGLE_CLOUD_LOCATION="l"
        )
        assert "google" in brains_from_env(env) and google.call_args.kwargs["vertexai"]
        env["PERSONA_ANTHROPIC_EFFORT"] = "invalid"
        with pytest.raises(ValueError, match="EFFORT"):
            brains_from_env(env)


async def test_idle_deadline_ignores_time_spent_waiting_for_the_subscriber():
    from ixylor_persona import BrainContext
    from ixylor_persona._hooks import _HookDispatcher
    from ixylor_persona.brain import _Generation
    from ixylor_persona.models import Attempt, Session
    from ixylor_persona.store import InMemoryStore

    async def brain(ctx):
        yield "one "
        yield "two"

    persona = load_personas(FIXTURES)[0]
    ctx = BrainContext(persona, "ps_" + "a" * 26, [], {}, "anam")
    attempt = Attempt("anam")
    store = InMemoryStore()
    await store.create(Session(ctx.session_id, persona, "anam", attempts=[attempt]))
    generation = _Generation(
        context=ctx,
        user_text="hi",
        user_turn=None,
        attempt=1,
        brain=brain,
        store=store,
        on_transcript=None,
        on_event=None,
        created=0.0,
        hooks=_HookDispatcher(),
        idle_timeout_seconds=0.02,
        attempt_key=attempt.key,
    )
    generation.ensure_started(lambda _: None)
    while not generation.done:
        changed = generation.changed
        generation.request_more()
        await changed.wait()
        await asyncio.sleep(0.05)  # a slow subscriber, longer than the idle deadline
    assert generation.chunks == ["one ", "two"] and not generation.failed
