"""Fixes of 0.4.6 that have nothing to do with several servers."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import FastAPI

from ixylor_persona import BrainContext, InMemoryStore, Persona, PersonaServer
from ixylor_persona._diagnostics import _https_base
from ixylor_persona._hooks import _HookDispatcher
from ixylor_persona._logging import _SAFE_EXTRAS
from ixylor_persona.brain import BrainRuns, _Generation
from ixylor_persona.brains import AzureOpenAIBrain, FallbackBrain, Finished, LLMRequest, TextDelta
from ixylor_persona.config import load_personas
from ixylor_persona.models import Session, TranscriptTurn
from ixylor_persona.providers.tavus import transcript_turns
from ixylor_persona.testing import FakeProviderAdapter

PERSONA = {
    "name": "coach",
    "prompt": "Coach.",
    "failover": {"order": ["anam"]},
    "providers": {"anam": {"avatar_id": "a", "voice_id": "v"}},
}


class Model:
    def __init__(self, name: str, *events: Any) -> None:
        self.name = name
        self.events = events
        self.closed = 0

    async def stream(self, _: LLMRequest) -> AsyncIterator[TextDelta | Finished]:
        for event in self.events:
            if isinstance(event, Exception):
                raise event
            yield event

    async def aclose(self) -> None:
        self.closed += 1


def context() -> BrainContext:
    persona = Persona.model_validate(PERSONA)
    return BrainContext(persona, "s", [{"role": "user", "content": "Hi"}], {}, "anam")


GOOD = (TextDelta("Hello there."), Finished("stop"))


@pytest.mark.parametrize(
    "events",
    [
        (KeyError("a bug in an own adapter"),),
        (),  # ends without a word and without Finished
        (Finished("stop"),),
    ],
)
async def test_the_next_llm_answers_whatever_goes_wrong_with_the_first(events: Any) -> None:
    brain = FallbackBrain(
        {"one": Model("one", *events), "two": Model("two", *GOOD)}, ["one", "two"]
    )
    assert "".join([piece async for piece in brain(context())]) == "Hello there."


async def test_an_adapter_that_forgets_finished_still_answers() -> None:
    brain = FallbackBrain({"one": Model("one", TextDelta("Fine."))}, ["one"])
    assert "".join([piece async for piece in brain(context())]) == "Fine."


async def test_an_adapter_that_raises_before_it_streams_is_replaced() -> None:
    broken = SimpleNamespace(name="one", stream=lambda _: 1 / 0)
    brain = FallbackBrain({"one": broken, "two": Model("two", *GOOD)}, ["one", "two"])  # type: ignore[dict-item]
    assert "".join([piece async for piece in brain(context())]) == "Hello there."


@pytest.mark.parametrize("given", ["brain", "brains"])
async def test_the_models_are_closed_at_shutdown_once(given: str) -> None:
    model = Model("one", *GOOD)
    llms = {"one": model}
    options: dict[str, Any] = (
        {"brains": llms} if given == "brains" else {"brain": FallbackBrain(llms, ["one"])}
    )
    server = PersonaServer(
        public_base_url="https://host",
        brain_secret="s",
        adapters={"anam": FakeProviderAdapter("anam")},
        **options,
    )
    async with server.lifespan(FastAPI()):
        pass
    assert model.closed == 1


async def test_a_partial_answer_is_kept_when_a_new_turn_comes_while_it_is_saved() -> None:
    saving, go_on = asyncio.Event(), asyncio.Event()

    class SlowStore(InMemoryStore):
        async def append_turn(self, session_id: str, turn: TranscriptTurn) -> None:
            saving.set()
            await go_on.wait()
            await super().append_turn(session_id, turn)

    async def brain(_: BrainContext) -> AsyncIterator[str]:
        yield "Half an ans"
        raise RuntimeError("the model broke off")

    from ixylor_persona.models import Attempt

    store = SlowStore()
    ctx = context()
    ctx.session_id = "ps_" + "a" * 26
    attempt = Attempt("anam")
    await store.create(Session(ctx.session_id, ctx.persona, "anam", attempts=[attempt]))
    runs = BrainRuns()
    generation = _Generation(
        context=ctx,
        user_text="Hi",
        attempt=1,
        brain=brain,
        store=store,
        on_transcript=None,
        on_event=None,
        created=0,
        hooks=_HookDispatcher(),
        attempt_key=attempt.key,
    )
    runs.register(generation)
    generation.ensure_started(runs.finished)
    generation.request_more()
    while not generation.chunks:
        await asyncio.sleep(0)
    generation.request_more()
    await saving.wait()
    superseding = asyncio.create_task(runs.supersede(ctx.session_id))
    await asyncio.sleep(0.05)
    go_on.set()
    await superseding
    session = await store.get(ctx.session_id)
    assert session is not None
    assert [(t.text, t.interrupted) for t in session.history] == [("Half an ans", True)]


@pytest.mark.parametrize("content", [None, 5, ["x"]])
def test_a_tavus_entry_without_words_is_left_out(content: Any) -> None:
    entries = [{"role": "user", "content": content}, {"role": "assistant", "content": "Hi"}]
    assert [turn.text for turn in transcript_turns(entries)] == ["Hi"]


async def test_azure_gets_the_limit_under_its_present_name() -> None:
    asked: dict[str, Any] = {}

    async def create(**options: Any) -> Any:
        asked.update(options)
        raise TimeoutError

    client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    brain = AzureOpenAIBrain(
        endpoint="https://e", api_version="v", client=client, deployment="d", max_tokens=50
    )  # type: ignore[arg-type]
    with pytest.raises(Exception, match="timeout"):
        async for _ in brain.stream(LLMRequest("s", (), "s", "g")):
            pass
    assert asked["max_completion_tokens"] == 50 and "max_tokens" not in asked


@pytest.mark.parametrize(
    "url", ["https://host?", "https://host#", "https://host/base?", "https://host/#"]
)
def test_an_empty_query_or_fragment_is_refused(url: str) -> None:
    with pytest.raises(ValueError, match="HTTPS URL"):
        _https_base(url, "/persona")


def test_the_number_of_unspoken_lines_reaches_json_logs() -> None:
    assert "lines" in _SAFE_EXTRAS


def test_an_invalid_persona_is_reported_without_its_text(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    with pytest.raises(ValueError) as error:
        load_personas([{**PERSONA, "prompt": ["The secret plan"], "greeting": 5}])
    text = str(error.value)
    assert "secret plan" not in text
    assert "personas[0]" in text and "prompt" in text and "greeting" in text
