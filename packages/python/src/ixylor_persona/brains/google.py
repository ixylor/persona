"""Google streaming adapter."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import TYPE_CHECKING

from ._types import Finished, LLMRequest, TextDelta, _alternating, _error

if TYPE_CHECKING:
    from google.genai import Client

_FILTERS = frozenset(
    ("SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION", "IMAGE_SAFETY")
)


class GoogleBrain:
    """Stream a Gemini model with an API key or Vertex credentials."""

    def __init__(
        self,
        *,
        model: str,
        api_key: str | None = None,
        vertexai: bool = False,
        project: str | None = None,
        location: str | None = None,
        client: Client | None = None,
        name: str = "google",
        max_output_tokens: int | None = None,
    ) -> None:
        try:
            from google.genai import Client, types
        except ImportError as exc:
            raise ImportError("pip install 'ixylor-persona[google]'") from exc
        self._types = types
        self._client = (
            client
            if client is not None
            else Client(
                api_key=api_key,
                vertexai=vertexai,
                project=project,
                location=location,
                http_options=types.HttpOptions(
                    # With an API key the client defaults to "v1", which does not serve the
                    # ``-latest`` model names; "v1beta" serves those and the versioned ones.
                    api_version=None if vertexai else "v1beta",
                    retry_options=types.HttpRetryOptions(attempts=1),
                ),
            )
        )
        self.name = name
        self._model = model
        self._tokens = max_output_tokens

    async def aclose(self) -> None:
        """Close both transports of the Google SDK client at server shutdown."""
        try:
            await self._client.aio.aclose()
        finally:
            self._client.close()

    async def stream(self, request: LLMRequest) -> AsyncIterator[TextDelta | Finished]:
        """Stream the first candidate's spoken parts only."""
        system, turns = _alternating(request)
        types = self._types
        result = Finished("stop")
        try:
            contents = [
                types.Content(
                    role="model" if m["role"] == "assistant" else "user",
                    parts=[types.Part(text=m["content"])],
                )
                for m in turns
            ]
            config = types.GenerateContentConfig(
                system_instruction=system, max_output_tokens=self._tokens
            )
            stream = await self._client.aio.models.generate_content_stream(
                model=self._model, contents=contents, config=config
            )
            try:
                async for chunk in stream:
                    if chunk.prompt_feedback and chunk.prompt_feedback.block_reason:
                        result = Finished("content_filter")
                        break
                    if not chunk.candidates:
                        continue
                    candidate = chunk.candidates[0]
                    if candidate.content:
                        for part in candidate.content.parts or ():
                            if part.text and not part.thought:
                                yield TextDelta(part.text)
                    if candidate.finish_reason in _FILTERS:
                        result = Finished("content_filter")
                        break
                    if candidate.finish_reason == "MAX_TOKENS":
                        result = Finished("length")
                        break
            finally:
                if hasattr(stream, "aclose"):
                    await stream.aclose()
        except Exception as exc:
            raise _error(exc) from exc
        yield result
