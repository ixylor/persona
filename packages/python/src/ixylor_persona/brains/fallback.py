"""Per-process fallback, session affinity and circuit breakers."""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections import OrderedDict
from collections.abc import AsyncGenerator, AsyncIterator, Callable, Mapping, Sequence
from contextlib import aclosing
from dataclasses import dataclass, replace
from typing import cast

from ixylor_persona.models import BrainContext

from ._types import Finished, LLMAdapter, LLMError, LLMRequest, Message, TextDelta, _error

_Brain = Callable[[BrainContext], AsyncIterator[str]]
_log = logging.getLogger("ixylor_persona.brains")


_EXHAUSTED_LINE = "Sorry, I can't answer that right now."


class BrainExhaustedError(Exception):
    """Every eligible model failed to answer."""

    code = "brain_exhausted"


@dataclass
class _Session:
    last: float
    start: int = 0
    active: str | None = None
    reason: str | None = None


@dataclass
class _Circuit:
    failures: int = 0
    until: float | None = None
    trial: bool = False


def _order(names: Sequence[str], llms: Mapping[str, object]) -> tuple[str, ...]:
    if isinstance(names, (str, bytes)) or not isinstance(names, Sequence) or not names:
        raise ValueError(f"brain_order must be a non-empty sequence: {names!r}")
    seen = set()
    for name in names:
        if not isinstance(name, str) or not name or name not in llms or name in seen:
            raise ValueError(f"brain_order: missing or duplicate entry {name!r}")
        seen.add(name)
    return tuple(names)


async def _plain(
    brain: _Brain, ctx: BrainContext, system: str
) -> AsyncIterator[TextDelta | Finished]:
    if system != ctx.persona.prompt:
        ctx = replace(ctx, persona=ctx.persona.model_copy(update={"prompt": system}))
    try:
        stream = brain(ctx)
        try:
            async for text in stream:
                if text:
                    yield TextDelta(text)
        finally:
            if close := getattr(stream, "aclose", None):
                await close()
    except Exception as exc:
        raise LLMError("error", error_class=type(exc).__name__) from exc
    yield Finished("stop")


async def _read(stream: AsyncIterator[TextDelta | Finished]) -> TextDelta | Finished:
    try:
        return await anext(stream)
    except StopAsyncIteration:
        return Finished("stop")  # an adapter that forgot to say so


class FallbackBrain:
    """Ordered streaming brain. Sessions and shared circuits live in this process only."""

    def __init__(
        self,
        llms: Mapping[str, LLMAdapter | _Brain],
        order: Sequence[str],
        *,
        hold_back_words: int = 3,
        hold_back_max_seconds: float = 0.6,
        first_token_timeout_seconds: float = 6.0,
        idle_timeout_seconds: float = 10.0,
        breaker_threshold: int = 3,
        breaker_cooldown_seconds: float = 30.0,
        exhausted_line: str = _EXHAUSTED_LINE,
        session_ttl_seconds: float = 7200,
        max_sessions: int = 10_000,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._llms = dict(llms)
        self._order = _order(order, llms)
        if max_sessions < 1 or breaker_threshold < 1 or hold_back_words < 0:
            raise ValueError("Invalid max_sessions, breaker_threshold or hold_back_words")
        self._words = hold_back_words
        self._hold = hold_back_max_seconds
        self._first = first_token_timeout_seconds
        self._idle = idle_timeout_seconds
        self._threshold = breaker_threshold
        self._cooldown = breaker_cooldown_seconds
        self._line = exhausted_line
        self._ttl = session_ttl_seconds
        self._limit = max_sessions
        self._clock = clock
        self._sessions: OrderedDict[str, _Session] = OrderedDict()
        self._circuits = {name: _Circuit() for name in llms}

    def _lookup(self, sid: str) -> _Session | None:
        state = self._sessions.get(sid)
        if state and self._clock() - state.last >= self._ttl:
            del self._sessions[sid]
            return None
        return state

    def _entry_ready(self, name: str) -> bool:
        entry = self._llms.get(name)
        return callable(entry.stream) if isinstance(entry, LLMAdapter) else callable(entry)

    async def _probe_primary(self, name: str, ctx: BrainContext) -> None:
        """Read one spoken delta from the selected model and close its stream."""
        llm = self._llms[name]
        probe: Message = {"role": "user", "content": "Reply only with OK."}
        ctx = replace(ctx, messages=[{"role": probe["role"], "content": probe["content"]}])
        request = LLMRequest(
            ctx.persona.prompt,
            (probe,),
            ctx.session_id,
            ctx.generation_id,
        )
        stream = (
            llm.stream(request)
            if isinstance(llm, LLMAdapter)
            else _plain(llm, ctx, ctx.persona.prompt)
        )
        try:
            async for event in stream:
                if isinstance(event, TextDelta) and event.text.strip():
                    return
        finally:
            if close := getattr(stream, "aclose", None):
                await close()
        raise BrainExhaustedError("The primary brain returned no spoken text.")

    async def aclose(self) -> None:
        """Close the clients of the models at server shutdown."""
        for close in [getattr(llm, "aclose", None) for llm in self._llms.values()]:
            if callable(close):
                await close()

    def active_llm(self, session_id: str) -> str | None:
        """Return the current or most recently attempted model."""
        state = self._lookup(session_id)
        return state.active if state else None

    def switch_reason(self, session_id: str) -> str | None:
        """Return the last failure kind that caused a switch."""
        state = self._lookup(session_id)
        return state.reason if state else None

    def _record(
        self, name: str, kind: str | None, ctx: BrainContext, circuit: _Circuit, trial: bool
    ) -> None:
        if self._circuits[name] is not circuit or (circuit.trial and not trial):
            return
        ids = {"session_id": ctx.session_id, "generation_id": ctx.generation_id}
        if kind in ("error", "timeout"):
            circuit.failures += 1
            if circuit.failures >= self._threshold or circuit.until is not None:
                circuit.until = self._clock() + self._cooldown
                _log.warning(
                    "brain.llm.circuit_opened",
                    extra={
                        "event": "brain.llm.circuit_opened",
                        "llm": name,
                        "failures": circuit.failures,
                        "cooldown_s": self._cooldown,
                        **ids,
                    },
                )
        elif kind is None:
            if circuit.until is not None:
                _log.info(
                    "brain.llm.circuit_closed",
                    extra={"event": "brain.llm.circuit_closed", "llm": name, **ids},
                )
            self._circuits[name] = _Circuit()

    async def _attempt(
        self, stream: AsyncIterator[TextDelta | Finished], ctx: BrainContext
    ) -> AsyncGenerator[str | Finished]:
        # A hold timer must never cancel the pending read. Only one read is in flight.
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self._first
        if ctx.first_token_deadline is not None:
            deadline = min(deadline, ctx.first_token_deadline)
        release_at = None
        released = False
        spoken = False
        held = ""
        read: asyncio.Task[TextDelta | Finished] | None = None

        async def close_stream() -> None:
            if read is not None:
                read.cancel()
                await asyncio.gather(read, return_exceptions=True)
            if close := getattr(stream, "aclose", None):
                await close()

        async def watch_cancellation() -> None:
            # A consumer may be suspended indefinitely at a yield, with no next read.
            await ctx.cancelled.wait()
            await close_stream()

        cancelled = asyncio.create_task(watch_cancellation())
        try:
            while not ctx.cancelled.is_set():
                if read is None:
                    read = asyncio.create_task(_read(stream))
                wake = min(deadline, release_at) if release_at is not None else deadline
                try:
                    async with asyncio.timeout(wake - loop.time()):
                        await asyncio.wait((read, cancelled), return_when=asyncio.FIRST_COMPLETED)
                except TimeoutError as exc:
                    if release_at is None or deadline <= release_at:
                        raise LLMError("timeout", error_class="TimeoutError") from exc
                    released = True
                    release_at = None
                    yield held
                    held = ""
                    continue
                if ctx.cancelled.is_set():
                    return
                event = read.result()
                read = None
                if isinstance(event, Finished):
                    if event.reason in ("stop", "length") and spoken and held:
                        yield held
                    yield event
                    return
                if not event.text:
                    continue
                spoken = spoken or bool(event.text.strip())
                deadline = loop.time() + self._idle
                if released:
                    yield event.text
                    continue
                held += event.text
                if release_at is None:
                    release_at = loop.time() + self._hold
                if self._words == 0 or len(re.findall(r"\S+\s", held)) >= self._words:
                    released = True
                    release_at = None
                    yield held
                    held = ""
        finally:
            if ctx.cancelled.is_set():
                await cancelled
            else:
                cancelled.cancel()
                await asyncio.gather(cancelled, return_exceptions=True)
                await close_stream()

    async def __call__(self, ctx: BrainContext) -> AsyncGenerator[str, None]:
        """Try each eligible model once, continuing after any already spoken text."""
        order = self._order if ctx.brain_order is None else _order(ctx.brain_order, self._llms)
        sid = ctx.session_id
        now = self._clock()
        state = self._lookup(sid) or _Session(now)
        state.last = now
        self._sessions[sid] = state
        self._sessions.move_to_end(sid)
        if len(self._sessions) > self._limit:
            self._sessions.popitem(last=False)
        candidates = list(enumerate(order))[state.start :]
        ready = [
            (i, n)
            for i, n in candidates
            if not self._circuits[n].trial
            and ((until := self._circuits[n].until) is None or until <= now)
        ]
        ids = {"session_id": sid, "generation_id": ctx.generation_id}
        tried: list[str] = []
        released = ""
        kind = ""
        sticky = False
        for index, name in ready or candidates:
            if ctx.cancelled.is_set():
                return
            # A concurrent turn may have advanced this session while we were streaming.
            if index < state.start:
                continue
            circuit = self._circuits[name]
            trial = circuit.until is not None
            if trial:
                if circuit.trial or (
                    ready and circuit.until is not None and circuit.until > self._clock()
                ):
                    continue
                circuit.trial = True
            if tried:
                state.reason = kind
                _log.info(
                    "brain.llm.switched",
                    extra=dict(
                        ids,
                        event="brain.llm.switched",
                        from_llm=tried[-1],
                        to_llm=name,
                        reason=kind,
                        sticky=sticky,
                    ),
                )
            tried.append(name)
            state.active = name
            system = ctx.persona.prompt
            if released:
                system += f'\n\nYou were cut off while answering the last user message. You had already said: "{released}". Continue exactly from there without repeating any of it.'
            llm = self._llms[name]
            request = LLMRequest(
                system, tuple(cast(Message, m.copy()) for m in ctx.messages), sid, ctx.generation_id
            )
            start = len(released)
            status = None
            error_class = None
            kind = "empty"
            spoken = False
            try:
                try:
                    stream = (
                        llm.stream(request)
                        if isinstance(llm, LLMAdapter)
                        else _plain(llm, ctx, system)
                    )
                    async with aclosing(self._attempt(stream, ctx)) as events:
                        async for item in events:
                            if isinstance(item, str):
                                released += item
                                spoken = spoken or bool(item.strip())
                                yield item
                            elif item.reason in ("refusal", "content_filter"):
                                kind = item.reason
                            elif spoken or start:
                                # A continuation may legitimately add nothing.
                                self._record(name, None, ctx, circuit, trial)
                                return
                except LLMError as exc:
                    kind, status, error_class = exc.kind, exc.status, exc.error_class
                except Exception as exc:  # noqa: BLE001 - an adapter's own bug is a failure like any other
                    error = _error(exc)
                    kind, status, error_class = error.kind, error.status, error.error_class
                if ctx.cancelled.is_set():
                    return
                sticky = kind in ("refusal", "content_filter")
                if sticky:
                    # The last model keeps answering: refusing one message must not end the talk.
                    state.start = max(state.start, min(index + 1, len(order) - 1))
                self._record(name, kind, ctx, circuit, trial)
            finally:
                if trial:
                    circuit.trial = False
            _log.warning(
                "brain.llm.failed",
                extra=dict(
                    ids,
                    event="brain.llm.failed",
                    llm=name,
                    kind=kind,
                    status=status,
                    error_class=error_class,
                    released=len(released) > start,
                ),
            )
        if ctx.cancelled.is_set():
            return
        _log.error("brain.llm.exhausted", extra=dict(ids, event="brain.llm.exhausted", tried=tried))
        line = self._line if ctx.brain_exhausted_line is None else ctx.brain_exhausted_line
        if line:
            yield line
        raise BrainExhaustedError()
