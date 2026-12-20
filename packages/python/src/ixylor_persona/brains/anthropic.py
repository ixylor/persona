"""Anthropic messages adapter."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import TYPE_CHECKING, Literal, TypedDict

from ._types import Finished, LLMRequest, TextDelta, _alternating, _error

if TYPE_CHECKING:
    from anthropic import AsyncAnthropic
    from anthropic.types import MessageParam, OutputConfigParam


class _Options(TypedDict, total=False):
    output_config: OutputConfigParam


class AnthropicBrain:
    """Stream Claude messages without thinking or tool content."""

    def __init__(
        self,
        *,
        model: str = "claude-opus-5-5",
        effort: Literal["low", "medium", "high", "max"] | None = None,
        max_tokens: int = 1024,
        api_key: str | None = None,
        client: AsyncAnthropic | None = None,
        name: str = "anthropic",
    ) -> None:
        try:
            import anthropic
        except ImportError as exc:
            raise ImportError("pip install 'ixylor-persona[anthropic]'") from exc
        self._client = (
            client
            if client is not None
            else anthropic.AsyncAnthropic(api_key=api_key, max_retries=0)
        )
        self.name = name
        self._model = model
        self._tokens = max_tokens
        self._options: _Options = {"output_config": {"effort": effort}} if effort else {}

    async def aclose(self) -> None:
        """Close the Anthropic SDK client at server shutdown."""
        await self._client.close()

    async def stream(self, request: LLMRequest) -> AsyncIterator[TextDelta | Finished]:
        """Read only raw text deltas and the terminal message delta."""
        system, turns = _alternating(request)
        messages: list[MessageParam] = []
        for msg in turns:
            if msg["role"] == "user":
                messages.append({"role": "user", "content": msg["content"]})
            else:
                messages.append({"role": "assistant", "content": msg["content"]})
        result = Finished("stop")
        try:
            async with self._client.messages.stream(
                model=self._model,
                system=system,
                messages=messages,
                max_tokens=self._tokens,
                **self._options,
            ) as stream:
                async for event in stream:
                    if (
                        event.type == "content_block_delta"
                        and event.delta.type == "text_delta"
                        and event.delta.text
                    ):
                        yield TextDelta(event.delta.text)
                    elif event.type == "message_delta":
                        if event.delta.stop_reason == "refusal":
                            result = Finished("refusal")
                        elif event.delta.stop_reason == "max_tokens":
                            result = Finished("length")
        except Exception as exc:
            raise _error(exc) from exc
        yield result
