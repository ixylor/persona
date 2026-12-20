"""Scripted adapter for deterministic tests."""

import asyncio
from collections.abc import AsyncIterator, Sequence

from ._types import Finished, LLMError, LLMRequest, TextDelta


class FakeLLM:
    """Play one script per request, repeating the last. Events block on asyncio.Event."""

    def __init__(
        self,
        *scripts: Sequence[TextDelta | Finished | LLMError | asyncio.Event],
        name: str = "fake",
    ) -> None:
        self.name = name
        self.requests: list[LLMRequest] = []
        self.closed: list[bool] = []
        self._scripts = scripts or ((),)

    async def stream(self, request: LLMRequest) -> AsyncIterator[TextDelta | Finished]:
        """Record the request and closure, adding a stop if omitted."""
        index = len(self.requests)
        self.requests.append(request)
        self.closed.append(False)
        try:
            for event in self._scripts[min(index, len(self._scripts) - 1)]:
                if isinstance(event, asyncio.Event):
                    await event.wait()
                elif isinstance(event, LLMError):
                    raise event
                elif isinstance(event, Finished):
                    yield event
                    return
                elif event.text:
                    yield event
            yield Finished("stop")
        finally:
            self.closed[index] = True
