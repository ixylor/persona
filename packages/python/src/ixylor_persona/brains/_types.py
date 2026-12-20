"""Portable spoken-text adapter contract."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Literal, Protocol, TypedDict, runtime_checkable


class Message(TypedDict):
    """One conversation turn."""

    role: Literal["user", "assistant"]
    content: str


@dataclass(frozen=True)
class LLMRequest:
    """One generation, including the current user turn."""

    system: str
    messages: tuple[Message, ...]
    session_id: str
    generation_id: str


@dataclass(frozen=True)
class TextDelta:
    """Spoken text only."""

    text: str


@dataclass(frozen=True)
class Finished:
    """Terminal outcome of a model stream."""

    reason: Literal["stop", "length", "refusal", "content_filter"]


class LLMError(Exception):
    """Sanitized upstream failure. The original exception is chained for debugging."""

    def __init__(
        self,
        kind: Literal["error", "timeout"],
        status: int | None = None,
        error_class: str = "LLMError",
    ) -> None:
        super().__init__(kind)
        self.kind = kind
        self.status = status
        self.error_class = error_class


@runtime_checkable
class LLMAdapter(Protocol):
    """Yield spoken deltas followed by exactly one terminal outcome, or raise LLMError."""

    name: str

    def stream(self, request: LLMRequest) -> AsyncIterator[TextDelta | Finished]:
        """Close the upstream stream even on early exit."""
        ...


def _error(exc: Exception) -> LLMError:
    status = (
        getattr(exc, "status_code", None)
        or getattr(exc, "code", None)
        or getattr(getattr(exc, "response", None), "status_code", None)
    )
    name = type(exc).__name__
    if isinstance(status, int):
        return LLMError("error", status, name)
    return LLMError(
        "timeout" if isinstance(exc, TimeoutError) or "Timeout" in name else "error",
        error_class=name,
    )


def _alternating(request: LLMRequest) -> tuple[str, list[Message]]:
    system = request.system
    turns: list[Message] = []
    for msg in request.messages:
        if turns and turns[-1]["role"] == msg["role"]:
            turns[-1]["content"] += "\n\n" + msg["content"]
        else:
            turns.append(msg.copy())
    if turns and turns[0]["role"] == "assistant":
        system += "\n\nYou opened the conversation by saying: " + turns.pop(0)["content"]
    return system, turns
