"""Bounded, exception-isolated dispatch of application callbacks.

Application hooks (``on_session_event``, ``on_transcript``) are user code: they may raise or
hang. Each call runs in its own background task with a timeout, so a hook can never lose a
grant, change how a provider start is classified, or delay cost-safety cleanup. Failures are
logged (``hook.failed`` ERROR, ``hook.timeout`` WARNING), never raised.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

_log = logging.getLogger("ixylor_persona.hooks")

HOOK_TIMEOUT_SECONDS = 10.0
"""Longest time one application hook call may run before it is cancelled."""


class _HookDispatcher:
    """Run application hook calls in tracked background tasks, bounded and isolated.

    Internal: one instance per :class:`~ixylor_persona.PersonaServer`.
    """

    def __init__(self, timeout: float = HOOK_TIMEOUT_SECONDS) -> None:
        self.timeout = timeout
        self._tasks: set[asyncio.Task[None]] = set()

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
        task = asyncio.create_task(self._run(hook, call, session_id, failure_event))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _run(
        self,
        hook: str,
        call: Callable[[], Awaitable[None]],
        session_id: str | None,
        failure_event: str,
    ) -> None:
        extra: dict[str, object] = {
            "session_id": session_id,
            "provider": None,
            "attempt": None,
            "hook": hook,
        }
        try:
            await asyncio.wait_for(_awaited(call), self.timeout)
        except TimeoutError:
            _log.warning("hook.timeout", extra={"event": "hook.timeout", **extra})
        except Exception as exc:  # noqa: BLE001 - application code must never break the SDK
            _log.error(
                failure_event,
                extra={"event": failure_event, "error_class": type(exc).__name__, **extra},
            )

    async def idle(self) -> None:
        """Wait until every dispatched call (including ones dispatched meanwhile) finished."""
        while self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)

    async def close(self, timeout: float) -> None:
        """Wait up to ``timeout`` for running calls, then cancel the rest (shutdown)."""
        if self._tasks:
            await asyncio.wait(set(self._tasks), timeout=timeout)
        for task in list(self._tasks):
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)


async def _awaited(call: Callable[[], Awaitable[None]]) -> None:
    await call()
