"""Azure chat completions adapter."""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable
from typing import TYPE_CHECKING

from ._types import Finished, LLMRequest, TextDelta, _error

if TYPE_CHECKING:
    from openai import AsyncAzureOpenAI
    from openai.types.chat import ChatCompletionMessageParam


class AzureOpenAIBrain:
    """Stream Azure chat completions using a key or an Entra token provider."""

    def __init__(
        self,
        *,
        endpoint: str,
        deployment: str,
        api_version: str,
        api_key: str | None = None,
        azure_ad_token_provider: Callable[[], str | Awaitable[str]] | None = None,
        client: AsyncAzureOpenAI | None = None,
        name: str = "azure",
        max_tokens: int | None = None,
        temperature: float | None = None,
    ) -> None:
        try:
            import openai
        except ImportError as exc:
            raise ImportError("pip install 'ixylor-persona[azure]'") from exc
        if client is None:
            if bool(api_key) == (azure_ad_token_provider is not None):
                raise ValueError("Supply exactly one of api_key or azure_ad_token_provider")
            client = openai.AsyncAzureOpenAI(
                azure_endpoint=endpoint,
                api_version=api_version,
                api_key=api_key,
                azure_ad_token_provider=azure_ad_token_provider,
                max_retries=0,
            )
        self._client = client
        self.name = name
        self._deployment = deployment
        self._tokens = max_tokens if max_tokens is not None else openai.omit
        self._temperature = temperature if temperature is not None else openai.omit

    async def aclose(self) -> None:
        """Close the Azure OpenAI SDK client at server shutdown."""
        await self._client.close()

    async def stream(self, request: LLMRequest) -> AsyncIterator[TextDelta | Finished]:
        """Ignore prompt annotations and non-text deltas."""
        messages: list[ChatCompletionMessageParam] = [{"role": "system", "content": request.system}]
        for msg in request.messages:
            if msg["role"] == "user":
                messages.append({"role": "user", "content": msg["content"]})
            else:
                messages.append({"role": "assistant", "content": msg["content"]})
        result = Finished("stop")
        try:
            stream = await self._client.chat.completions.create(
                model=self._deployment,
                messages=messages,
                stream=True,
                max_completion_tokens=self._tokens,
                temperature=self._temperature,
            )
            try:
                async for chunk in stream:
                    if not chunk.choices:
                        continue
                    choice = chunk.choices[0]
                    if choice.delta and choice.delta.content:
                        yield TextDelta(choice.delta.content)
                    if choice.finish_reason:
                        if choice.finish_reason in ("length", "content_filter"):
                            result = Finished(choice.finish_reason)
                        break
            finally:
                await stream.close()
        except Exception as exc:
            error = _error(exc)
            body = getattr(exc, "body", None)
            detail = body.get("error", body) if isinstance(body, dict) else {}
            if error.status != 400 or not (
                getattr(exc, "code", None) == "content_filter"
                or isinstance(detail, dict)
                and detail.get("code") == "content_filter"
            ):
                raise error from exc
            result = Finished("content_filter")
        yield result
