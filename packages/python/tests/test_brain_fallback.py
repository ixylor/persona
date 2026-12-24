"""Streaming chain behavior and lifecycle."""

import asyncio
import json
import logging
from dataclasses import replace

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st
from test_server import FIXTURES

from ixylor_persona import BrainContext, load_personas
from ixylor_persona._logging import _JsonFormatter
from ixylor_persona.brains import BrainExhaustedError, FallbackBrain, Finished, LLMError, TextDelta
from ixylor_persona.brains.testing import FakeLLM


def context(sid="s", **kwargs):
    return BrainContext(
        load_personas(FIXTURES)[0],
        sid,
        [{"role": "user", "content": "private message"}],
        {},
        "anam",
        generation_id="gen",
        **kwargs,
    )


async def answer(chain, ctx):
    return [chunk async for chunk in chain(ctx)]


@pytest.mark.parametrize(
    "failure",
    [
        LLMError("error", 503),
        LLMError("timeout"),
        Finished("refusal"),
        Finished("content_filter"),
        Finished("stop"),
    ],
)
async def test_before_release_and_stickiness(failure, caplog):
    caplog.set_level(logging.INFO, "ixylor_persona.brains")
    empty = failure == Finished("stop")
    a = FakeLLM([TextDelta(" " if empty else "secret"), failure], [TextDelta("ok")])
    b = FakeLLM([TextDelta("backup")])
    chain = FallbackBrain({"a": a, "b": b}, ["a", "b"])
    assert await answer(chain, context()) == ["backup"]
    assert a.closed == b.closed == [True]
    assert b.requests[0].system == context().persona.prompt
    assert chain.active_llm("s") == "b"
    sticky = failure in (Finished("refusal"), Finished("content_filter"))
    reason = "empty" if empty else failure.reason if isinstance(failure, Finished) else failure.kind
    assert chain.switch_reason("s") == reason
    records = [
        json.loads(_JsonFormatter().format(r))
        for r in caplog.records
        if r.name == "ixylor_persona.brains"
    ]
    failed, switched = records
    assert failed["event"] == "brain.llm.failed" and failed["released"] is False
    assert switched["event"] == "brain.llm.switched" and switched["sticky"] == sticky
    assert switched["generation_id"] == "gen" and switched["to_llm"] == "b"
    assert "secret" not in str(records) and "private message" not in str(records)
    assert await answer(chain, context()) == ["backup" if sticky else "ok"]
    assert await answer(chain, context("new")) == ["ok"]


@pytest.mark.parametrize(
    "words,expected", [(2, ["One two ", "three"]), (0, ["One ", "two ", "three"])]
)
async def test_continuation_after_release(words, expected):
    a = FakeLLM([TextDelta("One "), TextDelta("two "), TextDelta("three"), Finished("refusal")])
    b = FakeLLM([TextDelta(" four"), Finished("length")])
    chain = FallbackBrain({"a": a, "b": b}, ["a", "b"], hold_back_words=words)
    ctx = context()
    assert await answer(chain, ctx) == [*expected, " four"]
    assert (
        b.requests[0].system
        == ctx.persona.prompt
        + '\n\nYou were cut off while answering the last user message. You had already said: "One two three". Continue exactly from there without repeating any of it.'
    )
    assert b.requests[0].messages == tuple(ctx.messages)


async def test_hold_timer_preserves_pending_read():
    gate = asyncio.Event()
    a = FakeLLM([TextDelta("partial"), gate, TextDelta(" end")])
    chain = FallbackBrain({"a": a}, ["a"], hold_back_max_seconds=0.001)
    stream = chain(context())
    assert await anext(stream) == "partial"
    assert a.closed == [False]
    gate.set()
    assert [x async for x in stream] == [" end"]
    assert a.closed == [True]


@pytest.mark.parametrize("phase", ["first", "idle", "cap"])
async def test_model_deadlines(phase):
    a = FakeLLM([*([TextDelta("held")] if phase == "idle" else []), asyncio.Event()])
    b = FakeLLM([TextDelta("backup")])
    chain = FallbackBrain(
        {"a": a, "b": b},
        ["a", "b"],
        first_token_timeout_seconds=10 if phase == "cap" else 0.01,
        idle_timeout_seconds=0.01,
    )
    ctx = context()
    if phase == "cap":
        ctx.first_token_deadline = asyncio.get_running_loop().time() + 0.01
        async with asyncio.timeout(0.2):
            with pytest.raises(BrainExhaustedError):
                await answer(chain, ctx)
    else:
        assert await answer(chain, ctx) == ["backup"]
    assert chain.switch_reason("s") == "timeout" and a.closed == [True]


@pytest.mark.parametrize("mode", ["event", "cancel", "close"])
async def test_cancel_closes_pending_stream(mode):
    before = asyncio.all_tasks()
    a = FakeLLM([TextDelta("first"), asyncio.Event()])
    chain = FallbackBrain({"a": a}, ["a"], hold_back_words=0)
    ctx = context()
    stream = chain(ctx)
    assert await anext(stream) == "first"
    if mode == "close":
        await stream.aclose()
    else:
        task = asyncio.create_task(anext(stream))
        await asyncio.sleep(0)
        if mode == "event":
            ctx.cancelled.set()
        else:
            task.cancel()
        with pytest.raises(StopAsyncIteration if mode == "event" else asyncio.CancelledError):
            await task
    assert a.closed == [True]
    assert not asyncio.all_tasks() - before


async def test_event_closes_while_consumer_paused():
    llm = FakeLLM([TextDelta("first"), asyncio.Event()])
    stream_context = context()
    stream = FallbackBrain({"a": llm}, ["a"], hold_back_words=0)(stream_context)
    try:
        assert await anext(stream) == "first"
        stream_context.cancelled.set()
        for _ in range(5):
            await asyncio.sleep(0)
        assert llm.closed == [True]
    finally:
        await stream.aclose()


async def test_breaker_cooldown_reopen_and_reset(caplog):
    caplog.set_level(logging.INFO)
    now = 0
    fail = [LLMError("timeout")]
    a = FakeLLM(fail, fail, fail, [TextDelta("yes")], fail, [TextDelta("again")])
    b = FakeLLM([TextDelta("other")])
    chain = FallbackBrain({"a": a, "b": b}, ["a", "b"], clock=lambda: now, breaker_threshold=2)
    for i in range(3):
        assert await answer(chain, context(str(i))) == ["other"]
    assert len(a.requests) == 2
    now = 30
    for i in range(2):
        assert await answer(chain, context(str(i))) == ["other"]
    assert len(a.requests) == 3
    now = 60
    for expected in ("yes", "other", "again"):
        assert await answer(chain, context()) == [expected]
    assert caplog.messages.count("brain.llm.circuit_opened") == 2
    assert caplog.messages.count("brain.llm.circuit_closed") == 1


@pytest.mark.parametrize("line", ["", "unavailable"])
async def test_exhaustion_and_all_open(line, caplog):
    llms = {name: FakeLLM([LLMError("error")]) for name in "ab"}
    chain = FallbackBrain(llms, ["a", "b"], breaker_threshold=1, exhausted_line="default")
    for _ in range(2):
        chunks = []
        with pytest.raises(BrainExhaustedError):
            async for piece in chain(context(brain_exhausted_line=line)):
                chunks.append(piece)
        assert chunks == ([line] if line else [])
    assert caplog.records[-1].tried == ["a", "b"]
    assert all(len(llm.requests) == 2 for llm in llms.values())


async def test_lru_and_ttl():
    now = 0
    a = FakeLLM([Finished("refusal")])
    chain = FallbackBrain(
        {"a": a, "b": FakeLLM([TextDelta("ok")])},
        ["a", "b"],
        clock=lambda: now,
        max_sessions=2,
        session_ttl_seconds=2,
    )
    for sid in "1213":
        await answer(chain, context(sid))
    assert chain.active_llm("1") == "b" and chain.active_llm("2") is None
    now = 2
    assert chain.switch_reason("1") is None
    await answer(chain, context("1"))
    assert len(a.requests) == 4


async def test_plain_brain_override():
    async def bad(ctx):
        yield "start "
        raise RuntimeError("private")

    async def good(ctx):
        assert "start " in ctx.persona.prompt
        yield ""
        yield "end"

    chain = FallbackBrain({"bad": bad, "good": good}, ["good"], hold_back_words=0)
    assert await answer(chain, context(brain_order=("bad", "good"))) == ["start ", "end"]
    assert chain.switch_reason("s") == "error"


@pytest.mark.parametrize("order", [[], ["a", "a"], ["z"], "a", [1]])
def test_invalid_chain_order(order):
    with pytest.raises(ValueError, match="brain_order"):
        FallbackBrain({"a": FakeLLM()}, order)


@given(
    st.lists(
        st.lists(
            st.sampled_from(["error", "timeout", "empty", "refusal", "content_filter", "ok"]),
            min_size=3,
            max_size=3,
        ),
        min_size=1,
        max_size=6,
    )
)
@settings(max_examples=45, deadline=None)
async def test_outcome_sequences(turns):
    ctx = context()
    scripts = {name: [] for name in "abc"}
    expected = []
    start = 0
    for row in turns:
        called = []
        result = "exhausted"
        for i in range(start, 3):
            name = "abc"[i]
            kind = row[i]
            called.append(name)
            if kind == "ok":
                scripts[name].append([TextDelta(name)])
                result = name
                break
            if kind in ("content_filter", "refusal"):
                start = min(i + 1, 2)  # the last model is asked again next time
            scripts[name].append(
                []
                if kind == "empty"
                else [
                    TextDelta("discard"),
                    LLMError(kind) if kind in ("error", "timeout") else Finished(kind),
                ]
            )
        expected.append((called, result))
    models = {n: FakeLLM(*s) for n, s in scripts.items()}
    chain = FallbackBrain(models, list(models), breaker_threshold=20, exhausted_line="exhausted")
    for turn, (called, result) in enumerate(expected):
        chunks = []
        try:
            async for piece in chain(replace(ctx, generation_id=str(turn))):
                chunks.append(piece)
        except BrainExhaustedError:
            assert result == "exhausted"
        else:
            assert result != "exhausted"
        assert chunks == [result]
        assert [
            n for n, m in models.items() if m.requests and m.requests[-1].generation_id == str(turn)
        ] == called


async def test_continuation_that_adds_nothing_completes_without_the_exhausted_line():
    a = FakeLLM([TextDelta("All done. "), LLMError("error", 503)])
    b = FakeLLM([Finished("stop")])
    chain = FallbackBrain({"a": a, "b": b}, ["a", "b"], hold_back_words=0)
    assert await answer(chain, context()) == ["All done. "]
    assert "All done." in b.requests[0].system


async def test_one_refused_message_does_not_silence_the_only_model():
    only = FakeLLM([Finished("refusal")], [TextDelta("Happy to help.")])
    chain = FallbackBrain({"only": only}, ["only"], exhausted_line="Sorry.")
    with pytest.raises(BrainExhaustedError):
        async for _ in chain(context()):
            pass
    assert await answer(chain, context()) == ["Happy to help."]
