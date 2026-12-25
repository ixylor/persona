"""OpenAI-compatible brain HTTP handling.

Each new user turn starts one *generation*: a task that pulls the application brain and
stores the result. HTTP requests are *subscribers* that stream a generation's chunks. A
provider retry of the same user turn joins the in-flight generation, or replays a just
finished one, so the brain is never invoked twice for one turn (SPEC §5.1).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
import uuid
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AbstractAsyncContextManager, nullcontext
from copy import deepcopy
from types import MappingProxyType

from fastapi import Request
from fastapi.responses import JSONResponse, StreamingResponse

from ._hooks import _HookDispatcher
from .config import ProviderName
from .marker import (
    _perception_blocks,
    canonical_turn_text,
    cut_perception,
    find_all_markers,
    is_silence_notice,
    strip_noise,
)
from .models import BrainContext, PerceptionItem, Session, SessionEvent, TranscriptTurn, utcnow
from .store import SessionStore

Brain = Callable[[BrainContext], AsyncIterator[str]]
TranscriptHook = Callable[[str, TranscriptTurn], Awaitable[None]]
EventHook = Callable[[str, SessionEvent], Awaitable[None]]
CommitGate = Callable[[str, str], Awaitable[str | None]]
"""``(session_id, text_sha256) -> turn_id``: atomically consume a matching unexpired PTT commit."""
_log = logging.getLogger(__name__)

_RETRY_WINDOW_SECONDS = 2.0
"""A repeated identical user turn within this window is a provider retry, not a new turn."""
_FINALIZE_TIMEOUT_SECONDS = 5.0
_HANDS_FREE_CUTOFF_SECONDS = 0.5
_UNSPACED = re.compile(
    "[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]"
)
"""Thai, Lao, Burmese, Khmer, Japanese and Chinese: written without spaces between words."""
_ANAM_COMPLAINT = "Validation feedback:\n"
_MAX_USER_TEXT = 16_000
"""Longest user text of one turn, in characters: far beyond speech, but not unlimited."""
_DROPPED_TURN_SECONDS = 30.0
_TRAILING_SPEECH_SECONDS = 2.5
"""How long after a committed turn Anam may still send speech from before the release."""
"""How long a provider may repeat a committed turn whose request it dropped."""
"""Upper bound for closing the brain and persisting a turn after it finishes or is cancelled."""
_UNSTARTED_TTL_SECONDS = 30.0
"""Generations whose response was never streamed are forgotten after this long."""


def _chunk(chunk_id: str, model: str, delta: dict[str, str], finish: str | None = None) -> str:
    return (
        "data: "
        + json.dumps(
            {
                "id": chunk_id,
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }
        )
        + "\n\n"
    )


def _extra(sid: str, provider: ProviderName, attempt: int, **details: object) -> dict[str, object]:
    return {"session_id": sid, "provider": provider, "attempt": attempt, **details}


def ptt_text_hash(text: str) -> str:
    """Return the push-to-talk commit hash: SHA-256 hex of the canonical UTF-8 text."""
    return hashlib.sha256(canonical_turn_text(text).encode("utf-8")).hexdigest()


def _dispatch_transcript(
    hooks: _HookDispatcher, hook: TranscriptHook | None, sid: str, turn: TranscriptTurn
) -> None:
    """Send one stored turn to ``on_transcript``, after the session's earlier callbacks."""
    if hook is not None:
        hooks.dispatch(
            "on_transcript",
            lambda: hook(sid, turn),
            session_id=sid,
            failure_event="brain.hook.failed",
        )


class _Generation:
    """One brain invocation for one user turn, shared by every request for that turn."""

    def __init__(
        self,
        *,
        context: BrainContext,
        user_text: str,
        attempt: int,
        brain: Brain,
        store: SessionStore,
        on_transcript: TranscriptHook | None,
        on_event: EventHook | None,
        created: float,
        hooks: _HookDispatcher,
        first_token_timeout_seconds: float | None = None,
        idle_timeout_seconds: float | None = None,
        attempt_key: str | None = None,
    ) -> None:
        self.context = context
        context.generation_id = uuid.uuid4().hex
        context.attempt = attempt
        self._first = first_token_timeout_seconds
        self._idle = idle_timeout_seconds
        self.sid = context.session_id
        self.provider: ProviderName = context.provider
        self.attempt = attempt
        self._attempt_key = attempt_key
        self.user_text = user_text
        self.chunks: list[str] = []
        self.committed = False
        """True when a PTT commit admitted this turn; only such runs may be joined in PTT."""
        self.turn_id: str | None = None
        """Browser turn id of the commit that admitted this run (push to talk only)."""
        self.done = False
        self.failed = False
        self.interrupted = False
        self.subscribers = 0
        self.created = created
        self.finished_at: float | None = None
        self.first_token_ms: float | None = None
        self.task: asyncio.Task[None] | None = None
        self._brain = brain
        self._store = store
        self._on_transcript = on_transcript
        self._on_event = on_event
        self._hooks = hooks
        self._changed = asyncio.Event()
        self._demand = asyncio.Event()
        self._cancel_requested = False
        self._running = False
        self._answer_closed = False
        self._complete = False
        """True once the brain has finished: only saving the answer is left."""
        self.before_hold = False
        """True once the user pressed to talk again: later requests are new speech."""
        self.persisting = asyncio.Lock()
        self._on_done: Callable[[_Generation], None] | None = None
        self._started_at = time.monotonic()

    @property
    def changed(self) -> asyncio.Event:
        """Event set at the next new chunk or at completion (capture it before checking)."""
        return self._changed

    @property
    def complete(self) -> bool:
        """True when the whole answer is there, also while it is still being saved."""
        return self._complete and not self.interrupted and not self.failed

    def _notify(self) -> None:
        previous, self._changed = self._changed, asyncio.Event()
        previous.set()

    def request_more(self) -> None:
        """Ask the generation to pull the next chunk from the brain (pull-based backpressure)."""
        self._demand.set()

    def ensure_started(self, on_done: Callable[[_Generation], None]) -> None:
        """Start the brain task once; ``on_done`` runs when it has finished and persisted."""
        if self.task is None and not self.done:
            self._on_done = on_done
            self.task = asyncio.create_task(self._run())

    def cancel(self) -> None:
        """Interrupt the brain once; the task then persists the partial answer and finishes."""
        if self.done or self._cancel_requested:
            return
        self._cancel_requested = True
        if self._complete or self.failed:
            self.before_hold = True  # nothing left to cut off: let it be saved, then retire it
            return
        self.context.cancelled.set()
        if not self._running:
            self.interrupted = True
            self.done = True
            self._notify()
        if self.task is not None and not self.task.done():
            self.task.cancel()

    async def wait_finished(self, timeout: float) -> None:
        """Wait (bounded) for the task to finish; never cancels it."""
        if self.task is not None and not self.task.done():
            await asyncio.wait({self.task}, timeout=timeout)

    async def _run(self) -> None:
        self._running = True
        generator: AsyncIterator[str] | None = None
        loop = asyncio.get_running_loop()
        deadline = None if self._first is None else loop.time() + self._first
        self.context.first_token_deadline = deadline
        timer: asyncio.Timeout | None = None
        try:
            try:
                if not await self._can_start():
                    self.interrupted = True
                    return
                # Inside the guard: a brain callable that raises before returning its
                # iterator is a brain error like any other, never an escaped task failure.
                generator = self._brain(self.context)
                while True:
                    # Waiting for the subscriber to pull is backpressure, not a brain stall:
                    # the idle deadline starts when the brain is asked for its next chunk.
                    await self._demand.wait()
                    self._demand.clear()
                    if self.first_token_ms is not None:
                        deadline = None if self._idle is None else loop.time() + self._idle
                    timer = asyncio.timeout_at(deadline)
                    try:
                        async with timer:
                            piece = await anext(generator)
                    except StopAsyncIteration:
                        if timer.expired() and not self._cancel_requested:
                            raise TimeoutError from None  # the brain hid it and gave up
                        # A brain may swallow its cancellation and end as if it had finished.
                        self.interrupted = self._cancel_requested
                        self._complete = not self._cancel_requested
                        break
                    if self.context.cancelled.is_set():
                        self.interrupted = True
                        break
                    if not isinstance(piece, str):
                        raise TypeError("brain yielded a non-string chunk")
                    if self.first_token_ms is None and piece:
                        self.first_token_ms = (time.monotonic() - self._started_at) * 1000
                    self.chunks.append(piece)
                    self._notify()
            except asyncio.CancelledError:
                self.interrupted = True
            except Exception as exc:  # noqa: BLE001 - brain failures end the stream cleanly (§5.1.10)
                # Includes an upstream TimeoutError: it is a brain error, never a keepalive tick.
                self.failed = True
                _log.error(
                    "brain.error",
                    extra=_extra(
                        self.sid,
                        self.provider,
                        self.attempt,
                        event="brain.error",
                        generation_id=self.context.generation_id,
                        **(
                            {"reason": "first_token" if self.first_token_ms is None else "idle"}
                            if timer and timer.expired()
                            else {}
                        ),
                        error_class=type(exc).__name__,
                    ),
                )
            try:
                await asyncio.wait_for(self._finalize(generator), _FINALIZE_TIMEOUT_SECONDS)
            except Exception as exc:  # noqa: BLE001 - finalization is bounded and must not leak
                _log.error(
                    "brain.finalize.failed",
                    extra=_extra(
                        self.sid,
                        self.provider,
                        self.attempt,
                        event="brain.finalize.failed",
                        error_class=type(exc).__name__,
                    ),
                )
        finally:
            # Every exit, including a cancellation during finalization, tells subscribers.
            self.done = True
            if self._on_done is not None:
                self._on_done(self)
            self._notify()

    async def close_answer(self) -> None:
        """Store what was said so far, cut off unless it is complete; ignore anything later."""
        async with self.persisting:
            if self._answer_closed:
                return
            self._answer_closed = True
            if self.chunks:
                said = "".join(self.chunks)
                turn = TranscriptTurn("assistant", said, self.provider, "brain", not self.complete)
                await self._store.append_turn(self.sid, turn)
                if not turn.interrupted:
                    _dispatch_transcript(self._hooks, self._on_transcript, self.sid, turn)
        self._notify()

    async def _try_close_answer(self) -> None:
        """Close the answer, bounded; a failing store must not stop whoever is waiting."""
        try:
            await asyncio.wait_for(self.close_answer(), _FINALIZE_TIMEOUT_SECONDS)
        except Exception as exc:  # noqa: BLE001 - calls still have to be stopped after this
            _log.error(
                "brain.finalize.failed",
                extra=_extra(
                    self.sid,
                    self.provider,
                    self.attempt,
                    event="brain.finalize.failed",
                    error_class=type(exc).__name__,
                ),
            )

    async def _finalize(self, generator: AsyncIterator[str] | None) -> None:
        if self.interrupted:
            self.context.cancelled.set()
            _log.info(
                "brain.turn.cancelled",
                extra=_extra(self.sid, self.provider, self.attempt, event="brain.turn.cancelled"),
            )
        close = getattr(generator, "aclose", None) if generator is not None else None
        if callable(close):
            try:
                await close()
            except Exception as exc:  # noqa: BLE001 - a failing close must not lose the turn
                _log.warning(
                    "brain.close.failed",
                    extra=_extra(
                        self.sid,
                        self.provider,
                        self.attempt,
                        event="brain.close.failed",
                        error_class=type(exc).__name__,
                    ),
                )
        full = "".join(self.chunks)
        stale = await self._is_stale()
        turn = None
        async with self.persisting:
            if self._answer_closed:
                return
            self._answer_closed = True
            if full:
                # A cut-off answer keeps the provider that asked for it.
                turn = TranscriptTurn(
                    "assistant",
                    full,
                    self.provider,
                    "brain",
                    self.interrupted or self.failed or stale,
                )
                await self._store.append_turn(self.sid, turn)
        # Persist first, then hooks, in the background: a failing or hanging hook never
        # prevents persistence nor delays the stream's end.
        if turn is not None and not turn.interrupted:
            _dispatch_transcript(self._hooks, self._on_transcript, self.sid, turn)
        on_event = self._on_event
        if self.failed and on_event is not None:
            self._hooks.dispatch(
                "on_session_event",
                lambda: on_event(self.sid, SessionEvent("error")),
                session_id=self.sid,
                failure_event="brain.hook.failed",
            )
        if not self.interrupted and not self.failed:
            timing = _extra(
                self.sid,
                self.provider,
                self.attempt,
                generation_id=self.context.generation_id,
                first_token_ms=self.first_token_ms,
                total_ms=(time.monotonic() - self._started_at) * 1000,
            )
            _log.debug("brain.turn.completed", extra={"event": "brain.turn.completed", **timing})
            _log.info("brain.completed", extra={"event": "brain.completed", **timing})

    async def _is_stale(self) -> bool:
        current = await self._store.get(self.sid)
        return current is None or current.status == "ended" or len(current.attempts) != self.attempt

    async def _can_start(self) -> bool:
        current = await self._store.get(self.sid)
        return (
            current is not None
            and current.status != "ended"
            and len(current.attempts) == self.attempt
            and _admitted_provider(current, self._attempt_key) == self.provider
            and not self.context.cancelled.is_set()
        )


def _repeats(text: str, committed: str) -> bool:
    """True when ``text`` holds no words beyond a part of the committed turn."""

    def words(value: str) -> str:
        return " ".join("".join(c if c.isalnum() else " " for c in value.casefold()).split())

    part, whole = words(strip_noise(text)), words(committed)
    if not part or f" {part} " in f" {whole} ":
        return True
    return _UNSPACED.search(part) is not None and part in whole


class BrainRuns:
    """Track brain generations per session: coalesce retries, cancel on transitions.

    Internal: one instance per :class:`PersonaServer`; not part of the public API.
    """

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        """Use ``clock`` (monotonic seconds) for the retry window."""
        self._clock = clock
        self._active: dict[str, list[_Generation]] = {}
        self._recent: dict[str, _Generation] = {}
        self._dropped: dict[str, _Generation] = {}
        self._announcing: dict[str, int] = {}
        """Newest announced hold of each session whose browser announces them (0.4.3 on)."""
        self._overtaken: dict[str, frozenset[str]] = {}
        """Turns committed before the newest hold: too late to be answered now."""
        self._commits: dict[str, deque[str]] = {}
        """Newest committed turn ids of each session, to recognise a late announcement."""
        """Committed push-to-talk answer whose request the provider dropped, per session."""

    def in_flight(self, sid: str, user_text: str) -> _Generation | None:
        """Return the running generation for this exact user turn, if any."""
        return next(
            (
                g
                for g in self._active.get(sid, [])
                if g.user_text == user_text
                and not g.done
                and not g.before_hold
                and not g.context.cancelled.is_set()
            ),
            None,
        )

    def sessions(self) -> list[str]:
        """Return the sessions that have a reply under way."""
        return list(self._active)

    def answering(self, sid: str) -> bool:
        """True while the brain is working on an answer for this session."""
        return any(g.task is not None and not g.done for g in self._active.get(sid, []))

    def dropped(self, generation: _Generation) -> None:
        """Remember a committed turn whose provider request went away before it was answered."""
        if (
            generation.committed
            and not generation.before_hold
            and not generation.context.cancelled.is_set()
        ):
            self._dropped[generation.sid] = generation

    def turn_committed(self, sid: str, turn_id: str) -> None:
        """Remember that this turn is over, see :meth:`hold_started`."""
        self._commits.setdefault(sid, deque(maxlen=8)).append(turn_id)
        # Committed again, e.g. after the hold that overtook it was cancelled: answer it.
        self._overtaken[sid] = self._overtaken.get(sid, frozenset()) - {turn_id}

    def hold_started(self, sid: str, turn_id: str, seq: int | None = None) -> None:
        """The user began a new hold: no late request may get an earlier answer any more."""
        newest = self._announcing.get(sid, -1)
        self._announcing[sid] = max(newest, -1 if seq is None else seq)
        if turn_id in self._commits.get(sid, ()) or seq is not None and seq < newest:
            return  # it was delayed on the way: this turn, or a newer one, is already answered
        self._overtaken[sid] = frozenset(self._commits.get(sid, ()))
        self._dropped.pop(sid, None)
        for generation in self._active.get(sid, []):
            generation.before_hold = True
        if (recent := self._recent.get(sid)) is not None:
            recent.before_hold = True

    def overtaken(self, sid: str, turn_id: str) -> bool:
        """True when the user began to speak again before this turn's request arrived."""
        return turn_id in self._overtaken.get(sid, ())

    def committed(self, sid: str) -> _Generation | None:
        """Return the running or just finished answer to a committed push-to-talk turn."""
        for generation in self._active.get(sid, []):
            if (
                generation.committed
                and not generation.before_hold
                and not generation.done
                and not generation.context.cancelled.is_set()
            ):
                return generation
        recent = self._recent.get(sid)
        if (
            recent is not None
            and recent.committed
            and not recent.before_hold
            and recent.finished_at is not None
            and self._clock() - recent.finished_at <= _RETRY_WINDOW_SECONDS
        ):
            return recent
        return None

    def belongs(self, text: str, answer: _Generation, *, complaint: bool) -> bool:
        """True when an uncommitted Anam request is about the turn ``answer`` belongs to.

        Its own words, or a part of them, always are. Other text can be the last sound of that
        turn or the first of a new hold. Only a browser that announces holds settles which: its
        new hold has already retired the answer.
        """
        if strip_noise(text) and _repeats(text, answer.user_text):
            return True
        return answer.sid in self._announcing and (
            complaint
            or not strip_noise(text)
            or time.monotonic() - answer.created <= _TRAILING_SPEECH_SECONDS
        )

    def repeated(self, sid: str, belongs: Callable[[_Generation], bool]) -> _Generation | None:
        """Take the dropped turn a provider now asks for again, once and only while fresh."""
        dropped = self._dropped.get(sid)
        if (
            dropped is None
            or not belongs(dropped)
            or self._clock() - dropped.created > _DROPPED_TURN_SECONDS
        ):
            return None
        return self._dropped.pop(sid)

    def replay(self, sid: str, user_text: str) -> _Generation | None:
        """Return a just-completed generation for this exact user turn, inside the window."""
        recent = self._recent.get(sid)
        if (
            recent is None
            or recent.user_text != user_text
            or recent.interrupted
            or recent.failed
            or recent.finished_at is None
            or self._clock() - recent.finished_at > _RETRY_WINDOW_SECONDS
        ):
            return None
        return recent

    def register(self, generation: _Generation) -> None:
        """Track a new generation and forget expired bookkeeping."""
        now = self._clock()
        for sid, recent in list(self._recent.items()):
            if recent.finished_at is not None and now - recent.finished_at > _RETRY_WINDOW_SECONDS:
                del self._recent[sid]
        for sid, items in list(self._active.items()):
            kept = [
                g for g in items if g.task is not None or now - g.created <= _UNSTARTED_TTL_SECONDS
            ]
            if kept:
                self._active[sid] = kept
            else:
                del self._active[sid]
        self._active.setdefault(generation.sid, []).append(generation)

    def discard(self, generation: _Generation) -> None:
        """Forget a generation that was never started."""
        items = self._active.get(generation.sid, [])
        if generation in items:
            items.remove(generation)
        if not items:
            self._active.pop(generation.sid, None)

    def finished(self, generation: _Generation) -> None:
        """Move a finished generation from active to the replay slot."""
        generation.finished_at = self._clock()
        self.discard(generation)
        if (
            not generation.context.cancelled.is_set()
            and not generation._cancel_requested
            and not generation.interrupted
            and not generation.failed
        ):
            self._recent[generation.sid] = generation

    async def cancel_session(self, sid: str, timeout: float = _FINALIZE_TIMEOUT_SECONDS) -> None:
        """Cancel every generation of a session and wait (bounded) until each is persisted."""
        if (recent := self._recent.pop(sid, None)) is not None:
            recent.before_hold = True  # its stream may still be open and report a lost request
        self._announcing.pop(sid, None)
        self._overtaken.pop(sid, None)
        self._commits.pop(sid, None)
        await self.supersede(sid, timeout)

    async def supersede(self, sid: str, timeout: float = _FINALIZE_TIMEOUT_SECONDS) -> None:
        """Retire every generation of a session that a newer committed turn replaces.

        Started ones are cancelled and awaited, bounded, so what they already said is stored
        as interrupted before the newer user turn. A brain that ignores the cancellation is cut
        off there: nothing it says later is stored.
        """
        self._dropped.pop(sid, None)
        generations = list(self._active.pop(sid, []))
        for generation in generations:
            generation.cancel()
        tasks = {g.task for g in generations if g.task is not None and not g.task.done()}
        if tasks:
            await asyncio.wait(tasks, timeout=timeout)
        await asyncio.gather(
            *(
                generation._try_close_answer()
                for generation in generations
                if generation.task in tasks and not generation.task.done()
            )
        )

    async def supersede_hands_free(self, sid: str) -> None:
        """Retire older answers when the user speaks again in hands-free mode."""
        self._recent.pop(sid, None)
        await self.supersede(sid, _HANDS_FREE_CUTOFF_SECONDS)

    async def cancel_all(self, timeout: float = _FINALIZE_TIMEOUT_SECONDS) -> None:
        """Cancel every generation of every session (shutdown)."""
        await asyncio.gather(*(self.cancel_session(sid, timeout) for sid in list(self._active)))

    async def wait_idle(self, timeout: float = _FINALIZE_TIMEOUT_SECONDS) -> None:
        """Wait (bounded) until no started generation is running; used by tests and shutdown."""
        tasks = {
            g.task
            for items in self._active.values()
            for g in items
            if g.task is not None and not g.task.done()
        }
        if tasks:
            await asyncio.wait(tasks, timeout=timeout)


def _note(what: str, text: str) -> dict[str, str]:
    """Tell the LLM about words of the avatar in a message of the user."""
    return {"role": "user", "content": f"[{what}: {json.dumps(text, ensure_ascii=False)}]"}


def _brain_history(
    turns: list[TranscriptTurn], *, retry_of_last_user: bool
) -> list[dict[str, str]]:
    """Build ``ctx.messages`` from SDK brain history.

    A cut-off assistant turn followed by another assistant turn is dropped, and a retry of
    the last user turn drops whatever answers it already got, so the brain always sees
    history that ends with the user turn it must answer. Words the application had the avatar
    say are part of it.
    """
    brain_turns = [turn for turn in turns if turn.source == "brain" or turn.said_by == "browser"]
    if retry_of_last_user:
        last_user = max(
            (i for i, turn in enumerate(brain_turns) if turn.role == "user"), default=-1
        )
        brain_turns = brain_turns[: last_user + 1]
    messages: list[dict[str, str]] = []
    for index, turn in enumerate(brain_turns):
        following = brain_turns[index + 1] if index + 1 < len(brain_turns) else None
        if (
            turn.role == "assistant"
            and turn.interrupted
            and following is not None
            and following.role == "assistant"
            and following.said_by is None
        ):
            continue
        if turn.said_by == "browser":
            # Anyone can make their own browser claim this. As words of the assistant the LLM
            # would stand by them, so it gets them with no more weight than what the user says.
            messages.append(_note("The page had you say", turn.text))
            continue
        if turn.said_by == "server" and not messages:
            # LLM services refuse a conversation that begins with the assistant.
            messages.append(_note("You said", turn.text))
            continue
        previous = brain_turns[index - 1] if messages else None
        if (
            turn.role == "assistant"
            and previous is not None
            and messages[-1]["role"] == "assistant"
            and (turn.said_by or previous.said_by)
        ):
            messages[-1]["content"] += "\n" + turn.text
            continue
        messages.append({"role": turn.role, "content": turn.text})
    return messages


def _request_session(body: bytes) -> str | None:
    """Return the session a provider request is for, or ``None`` when it does not name one."""
    try:
        messages = json.loads(body)["messages"]
        found = {
            sid
            for message in messages
            if message.get("role") == "system" and isinstance(message.get("content"), str)
            for sid, _ in find_all_markers(message["content"])
        }
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        return None  # refused by the route itself
    return found.pop() if len(found) == 1 else None


async def handle_brain(
    request: Request,
    store: SessionStore,
    brain: Brain,
    on_transcript: TranscriptHook | None = None,
    on_event: EventHook | None = None,
    keepalive_seconds: float = 10,
    runs: BrainRuns | None = None,
    consume_commit: CommitGate | None = None,
    hooks: _HookDispatcher | None = None,
    first_token_timeout_seconds: float | None = None,
    idle_timeout_seconds: float | None = None,
    *,
    admission_lock: Callable[[str], AbstractAsyncContextManager[None]] | None = None,
) -> StreamingResponse | JSONResponse:
    """Resolve provider input to SDK history and stream the application brain.

    The request must carry exactly one marker naming the session's live attempt; a stale,
    unknown, unkeyed or conflicting marker gets an empty completion before anything is read
    or stored (SPEC §5.1 item 3a). In ``push_to_talk`` mode only a call whose user text matches
    a commit consumed through ``consume_commit`` (or that joins a running committed turn)
    reaches the brain; every other call gets an empty completion and is neither stored nor
    hooked (SPEC §5.1 item 12). Application hooks run through ``hooks`` (bounded, isolated).
    """
    try:
        body = await request.json()
        if not isinstance(body, dict) or not isinstance(body.get("messages"), list):
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        model = str(body.get("model", "ixylor-persona-brain"))
        streaming = body.get("stream") is True
        messages = body["messages"]
        markers = {
            marker
            for message in messages
            if isinstance(message, dict)
            and message.get("role") == "system"
            and isinstance(message.get("content"), str)
            for marker in find_all_markers(message["content"])
        }
        if not markers:
            _log.warning("Brain request missing session marker")
            return _error_response(model, "session_not_found", streaming)
        if len(markers) > 1:
            sids = {marker_sid for marker_sid, _ in markers}
            _log.warning(
                "brain.rejected_ambiguous",
                extra={
                    "event": "brain.rejected_ambiguous",
                    "session_id": next(iter(sids)) if len(sids) == 1 else None,
                    "provider": None,
                    "attempt": None,
                },
            )
            return _empty_completion(model, streaming)
        ((sid, key),) = markers
        spoken = [
            message["content"]
            for message in messages
            if isinstance(message, dict)
            and message.get("role") == "user"
            and isinstance(message.get("content"), str)
        ]
    except (ValueError, TypeError):
        return JSONResponse({"error": "invalid_request"}, status_code=400)

    runs = runs if runs is not None else BrainRuns()
    hooks = hooks if hooks is not None else _HookDispatcher()
    async with admission_lock(sid) if admission_lock is not None else nullcontext():
        session = await store.get(sid)
        if session is None:
            _log.warning("Brain request for unknown session")
            return _error_response(model, "session_not_found", streaming)
        if session.status == "ended":
            return JSONResponse({"error": "session_ended"}, status_code=410)
        provider = _admitted_provider(session, key)
        if provider is None:
            _log.info(
                "brain.rejected_stale",
                extra=_extra(
                    sid, session.provider, len(session.attempts), event="brain.rejected_stale"
                ),
            )
            return _empty_completion(model, streaming)
        if session.persona._brain_mode(provider) == "provider":
            return JSONResponse({"error": "provider_brain"}, status_code=403)
        # Anam answers silence with a request of its own that complains about the empty reply.
        # That text is Anam's, never something the user said.
        complaint = provider == "anam" and bool(spoken) and spoken[-1].startswith(_ANAM_COMPLAINT)
        if complaint:
            spoken = [text for text in spoken if not text.startswith(_ANAM_COMPLAINT)]
        if not spoken:
            return JSONResponse({"error": "missing_user_turn"}, status_code=400)
        raw_text = spoken[-1]
        # Only Tavus inserts perception blocks into user text. Remove them before any cut: half
        # a block would pass for something the user said.
        heard = cut_perception(raw_text) if provider == "tavus" else raw_text.strip()
        user_text = (strip_noise(heard) or heard)[:_MAX_USER_TEXT]
        if not user_text:  # e.g. only what the camera saw: nobody said anything
            return _empty_completion(model, streaming)
        committed = False
        turn_id: str | None = None
        repeated: _Generation | None = None
        generation = runs.in_flight(sid, user_text)
        if session.input_mode == "push_to_talk":
            # Commit-only gate. A fresh commit always wins: it is a new hold even when the same
            # words are still being answered, and it retires older answers of this session.
            # Without one, a provider retry may join a running committed turn; anything else is
            # suppressed. Nothing is replayed, so each commit answers exactly once.
            turn_id = (
                # The browser committed the exact text it sent, which may still hold noise marks.
                await consume_commit(sid, ptt_text_hash(heard)) if consume_commit else None
            )
            # A provider may drop a committed request and ask again, e.g. when its own end-of-turn
            # detection and the SDK's message both start one. The user is still owed the answer.
            asked = user_text
            anam = provider == "anam"
            if turn_id is None:
                repeated = runs.repeated(
                    sid,
                    lambda turn: (
                        turn.user_text == asked
                        or anam
                        and runs.belongs(asked, turn, complaint=complaint)
                    ),
                )
            if repeated is not None and repeated.complete:
                generation, repeated = repeated, None  # say it again, do not make it up again
            elif repeated is not None:
                turn_id, user_text = repeated.turn_id, repeated.user_text
            elif (
                turn_id is None
                and anam
                and (answer := runs.committed(sid)) is not None
                and runs.belongs(user_text, answer, complaint=complaint)
            ):
                # Anam speaks only the answer to its newest request. Its complaint, its late
                # transcript of the same words or the last sound before the button came up
                # replaces the committed turn there, and silence would silence that turn's
                # answer: give them all the same one.
                generation = answer
            if turn_id is not None:
                committed = True
                generation = None
                await runs.supersede(sid)
                if turn_id is not None and repeated is None and runs.overtaken(sid, turn_id):
                    # Keep what was said, but do not talk over what the user is saying now.
                    user_turn = TranscriptTurn("user", user_text, provider, "brain")
                    await store.append_turn(sid, user_turn)
                    _dispatch_transcript(hooks, on_transcript, sid, user_turn)
                    return _empty_completion(model, streaming)
            elif generation is None or not generation.committed:
                _log.info(
                    "ptt.suppressed",
                    extra=_extra(sid, provider, len(session.attempts), event="ptt.suppressed"),
                )
                return _empty_completion(model, streaming)
        elif generation is None:
            generation = runs.replay(sid, user_text)
        if generation is None:
            if not committed:
                await runs.supersede_hands_free(sid)
            previous = next(
                (
                    turn
                    for turn in reversed(session.history)
                    if turn.role == "user" and turn.source == "brain"
                ),
                None,
            )
            # A freshly committed PTT turn is a new turn by definition, never a provider retry.
            duplicate = (
                repeated is not None
                or not committed
                and bool(
                    previous
                    and previous.text == user_text
                    and (
                        complaint
                        or (utcnow() - previous.ts).total_seconds() <= _RETRY_WINDOW_SECONDS
                    )
                )
            )
            if not duplicate:
                notice = provider == "anam" and is_silence_notice(user_text)
                user_turn = TranscriptTurn(
                    "user", user_text, provider, "brain", said_by="provider" if notice else None
                )
                await store.append_turn(sid, user_turn)
                if not notice:
                    # Sent now: what the user said is final, whatever happens to the answer.
                    _dispatch_transcript(hooks, on_transcript, sid, user_turn)
            # A store may return detached copies. Re-read after append so the new turn is included.
            current = await store.get(sid)
            if current is None:
                return JSONResponse({"error": "session_not_found"}, status_code=404)
            persona = current.persona
            if persona.language:
                # Every brain reads its instructions here, so this one place covers them all.
                prompt = persona._with_language(persona.prompt)
                persona = persona.model_copy(update={"prompt": prompt})
            context = BrainContext(
                persona,
                sid,
                _brain_history(current.history, retry_of_last_user=duplicate),
                {
                    k: v
                    for k, v in {**current.metadata, **current.persona.metadata}.items()
                    if k != "auth"
                },
                provider,
                auth=MappingProxyType(deepcopy(current.auth)) if current.auth is not None else None,
                perception=tuple(PerceptionItem(k, v) for k, v in _perception_blocks(raw_text))
                if provider == "tavus" and current.persona.input.perception_to_brain
                else None,
                brain_order=tuple(current.persona.brain.order)
                if current.persona.brain.order
                else None,
                brain_exhausted_line=current.persona.brain.exhausted_line,
            )
            generation = _Generation(
                context=context,
                user_text=user_text,
                attempt=len(current.attempts),
                brain=brain,
                store=store,
                on_transcript=on_transcript,
                on_event=on_event,
                created=time.monotonic(),
                hooks=hooks,
                first_token_timeout_seconds=first_token_timeout_seconds,
                idle_timeout_seconds=idle_timeout_seconds,
                attempt_key=key,
            )
            generation.committed = committed
            generation.turn_id = turn_id
            runs.register(generation)
            _log.debug(
                "brain.turn.started",
                extra=_extra(
                    sid,
                    generation.provider,
                    generation.attempt,
                    event="brain.turn.started",
                    generation_id=generation.context.generation_id,
                ),
            )
        else:
            _log.info(
                "brain.turn.retry_joined",
                extra=_extra(
                    sid,
                    generation.provider,
                    generation.attempt,
                    event="brain.turn.retry_joined",
                    generation_id=generation.context.generation_id,
                ),
            )
    chunk_id = "chatcmpl-" + uuid.uuid4().hex
    shared = generation

    async def stream() -> AsyncIterator[str]:
        shared.subscribers += 1
        index = 0
        left = False
        try:
            yield _chunk(chunk_id, model, {"role": "assistant"})
            while True:
                changed = shared.changed
                if shared._answer_closed and not shared.done and index >= len(shared.chunks):
                    break
                if index < len(shared.chunks):
                    piece = shared.chunks[index]
                    index += 1
                    yield _chunk(chunk_id, model, {"content": piece})
                    continue
                if shared.done:
                    break
                if await request.is_disconnected():
                    left = True
                    break
                shared.ensure_started(runs.finished)
                shared.request_more()
                waiter = asyncio.ensure_future(changed.wait())
                try:
                    finished, _ = await asyncio.wait({waiter}, timeout=keepalive_seconds)
                finally:
                    waiter.cancel()
                if not finished:
                    yield ": keepalive\n\n"
            if not left:
                yield _chunk(chunk_id, model, {}, "stop")
                yield "data: [DONE]\n\n"
        except (asyncio.CancelledError, GeneratorExit):
            left = True
            raise
        finally:
            shared.subscribers -= 1
            if left and shared.subscribers == 0:
                runs.dropped(shared)
                if shared.task is None:
                    runs.discard(shared)
                else:
                    # The generation task persists the partial turn even if this request
                    # is cancelled again while waiting; the wait only keeps ordering tidy.
                    if not shared.complete:
                        shared.cancel()
                    await shared.wait_finished(_FINALIZE_TIMEOUT_SECONDS)

    if streaming:
        return StreamingResponse(stream(), media_type="text/event-stream")
    parts = []
    async for item in stream():
        if item.startswith("data: {"):
            parsed = json.loads(item[6:])
            content = parsed["choices"][0]["delta"].get("content")
            if content:
                parts.append(content)
    return JSONResponse(
        {
            "id": chunk_id,
            "object": "chat.completion",
            "model": model,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": "".join(parts)},
                    "finish_reason": "stop",
                }
            ],
        }
    )


def _admitted_provider(session: Session, key: str | None) -> ProviderName | None:
    """Provider of the live attempt named by a marker's attempt key, else ``None`` (reject).

    Admitted only when the key names the newest attempt and that attempt was not asked to
    stop. A session without attempts (no provider started yet) admits only unkeyed markers.
    """
    if not session.attempts:
        return session.provider if key is None else None
    current = session.attempts[-1]
    if key is None or key != current.key or current.stop_state != "none":
        return None
    return current.provider


def _empty_completion(model: str, streaming: bool) -> StreamingResponse | JSONResponse:
    """A valid completion that says nothing: the provider stays silent, nothing is stored."""
    chunk_id = "chatcmpl-" + uuid.uuid4().hex
    if not streaming:
        return JSONResponse(
            {
                "id": chunk_id,
                "object": "chat.completion",
                "model": model,
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": ""},
                        "finish_reason": "stop",
                    }
                ],
            }
        )

    async def empty() -> AsyncIterator[str]:
        yield _chunk(chunk_id, model, {"role": "assistant"})
        yield _chunk(chunk_id, model, {}, "stop")
        yield "data: [DONE]\n\n"

    return StreamingResponse(empty(), media_type="text/event-stream")


def _error_response(model: str, code: str, streaming: bool) -> StreamingResponse | JSONResponse:
    if not streaming:
        return JSONResponse({"error": code}, status_code=404)

    async def error() -> AsyncIterator[str]:
        yield "data: " + json.dumps({"error": {"code": code, "message": code}}) + "\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(error(), media_type="text/event-stream", status_code=404)
