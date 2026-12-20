"""Optional streaming models and per-session fallback."""

from typing import TYPE_CHECKING

from ._types import Finished, LLMAdapter, LLMError, LLMRequest, TextDelta
from .fallback import BrainExhaustedError, FallbackBrain
from .registry import brains_from_env

if TYPE_CHECKING:
    from .anthropic import AnthropicBrain
    from .azure_openai import AzureOpenAIBrain
    from .google import GoogleBrain

__all__ = [
    "AnthropicBrain",
    "AzureOpenAIBrain",
    "BrainExhaustedError",
    "FallbackBrain",
    "Finished",
    "GoogleBrain",
    "LLMAdapter",
    "LLMError",
    "LLMRequest",
    "TextDelta",
    "brains_from_env",
]


def __getattr__(name: str) -> type:
    if name == "AzureOpenAIBrain":
        from .azure_openai import AzureOpenAIBrain

        return AzureOpenAIBrain
    if name == "AnthropicBrain":
        from .anthropic import AnthropicBrain

        return AnthropicBrain
    if name == "GoogleBrain":
        from .google import GoogleBrain

        return GoogleBrain
    raise AttributeError(name)
