"""Example brains. Replace get_brain's registry for OpenAI-compatible or Azure OpenAI work."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator

from ixylor_persona.models import BrainContext


async def demo_brain(context: BrainContext) -> AsyncIterator[str]:
    """Stream a deliberately long answer so interruption can be observed."""
    last = next(
        (item["content"] for item in reversed(context.messages) if item["role"] == "user"),
        "hello",
    )
    reply = (
        f'You said: "{last}". Thanks for sharing that with me. '
        "I am taking a moment to think through what you said and answer in a clear, "
        "friendly way. This demo speaks slowly on purpose, one word at a time, so you "
        "can try the Interrupt button while I am still speaking. You can also switch "
        "providers or simulate a failure and watch the same conversation continue. "
        "I hope this gives you a useful way to test the room controls."
    )
    for word in reply.split():
        if context.cancelled.is_set():
            break
        yield word + " "
        await asyncio.sleep(0.04)


def get_brain(name: str):
    """Select a brain; future OpenAI-compatible implementations can be registered here."""
    if name == "demo":
        return demo_brain
    raise ValueError(f"Unknown PERSONA_BRAIN: {name}")
