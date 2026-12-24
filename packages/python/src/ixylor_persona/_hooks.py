"""Bounded, exception-isolated dispatch of application callbacks.

Application hooks (``on_session_event``, ``on_transcript``) are user code: they may raise or
hang. Each call runs in its own background task with a timeout, so a hook can never lose a
grant, change how a provider start is classified, or delay cost-safety cleanup. Failures are
logged (``hook.failed`` ERROR, ``hook.timeout`` WARNING), never raised.

Calls for one session run one at a time, in the order they were dispatched, so an application
sees a conversation in order and hears that it ended last. Sessions never wait for each other.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

_log = logging.getLogger("ixylor_persona.hooks")

HOOK_TIMEOUT_SECONDS = 10.0
"""Longest time one application hook call may run before it is cancelled."""


_CANCEL_GRACE_SECONDS = 1.0
"""Time a cancelled call gets to clean up before the session's next call starts."""


class _HookDispatcher:
    """Run application hook calls in tracked background tasks, bounded and isolated.

    Internal: one instance per :class:`~ixylor_persona.PersonaServer`.
    """

    def __init__(self, timeout: float = HOOK_TIMEOUT_SECONDS) -> None:
        self.timeout = timeout
        self._tasks: set[asyncio.Task[None]] = set()
        self._running: set[asyncio.Task[None]] = set()
        self._last: dict[str, asyncio.Task[None]] = {}
        """Newest call of each session, which the session's next call waits for."""

    def dispatch(
        self,
        hook: str,
        call: Callable[[], Awaitable[None]],
        *,
        session_id: str | None,
        failure_event: str = "hook.failed",
    ) -> None:
        """Start ``call()`` in the background; returns at once.

        ``call`` is a zero-argument factory, so a hook that raises before returning its
        awaitable is isolated too.
        """
        previous = self._last.get(session_id) if session_id is not None else None
        task = asyncio.create_task(self._run(hook, call, session_id, failure_event, previous))
        self._tasks.add(task)
        if session_id is not None:
            self._last[session_id] = task

        def finished(done: asyncio.Task[None]) -> None:
            self._tasks.discard(done)
            if session_id is not None and self._last.get(session_id) is done:
                del self._last[session_id]

        task.add_done_callback(finished)

    def _left(self, done: asyncio.Task[None]) -> None:
        self._running.discard(done)
        if not done.cancelled():
            done.exception()  # retrieved: reported by _run, or too late to matter

    async def _run(
        self,
        hook: str,
        call: Callable[[], Awaitable[None]],
        session_id: str | None,
        failure_event: str,
        previous: asyncio.Task[None] | None,
    ) -> None:
        if previous is not None:
            await asyncio.wait({previous})
        extra: dict[str, object] = {
            "session_id": session_id,
            "provider": None,
            "attempt": None,
            "hook": hook,
        }
        # Its own task: a call that ignores its cancellation is left behind, never waited for.
        running = asyncio.create_task(_awaited(call))
        self._running.add(running)
        running.add_done_callback(self._left)
        try:
            await asyncio.wait({running}, timeout=self.timeout)
            if not running.done():
                _log.warning("hook.timeout", extra={"event": "hook.timeout", **extra})
                running.cancel()
                await asyncio.wait({running}, timeout=min(self.timeout, _CANCEL_GRACE_SECONDS))
            elif not running.cancelled():
                running.result()
        except asyncio.CancelledError:
            running.cancel()
            raise
        except Exception as exc:  # noqa: BLE001 - application code must never break the SDK
            _log.error(
                failure_event,
                extra={"event": failure_event, "error_class": type(exc).__name__, **extra},
            )

    async def idle(self) -> None:
        """Wait until every dispatched call (including ones dispatched meanwhile) finished."""
        while self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
            await asyncio.sleep(0)  # finished tasks leave the set in their callbacks

    async def close(self, timeout: float) -> None:
        """Wait up to ``timeout`` for running calls, then cancel the rest (shutdown)."""
        if self._tasks:
            await asyncio.wait(set(self._tasks), timeout=timeout)
        if self._tasks:
            _log.warning(
                "hook.abandoned", extra={"event": "hook.abandoned", "count": len(self._tasks)}
            )
        # Including calls that ignored their own timeout and were left behind.
        for task in [*self._tasks, *self._running]:
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)


async def _awaited(call: Callable[[], Awaitable[None]]) -> None:
    await call()
