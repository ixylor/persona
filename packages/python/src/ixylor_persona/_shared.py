"""What a session store must offer so that several servers can run calls together.

Every call has one owner: the server that started it, or the one that took it over. All work for
the call happens there, so the order of turns, interruptions and callbacks needs no agreement
between servers. Other servers pass their requests on (see ``_relay``). Only the limits span
all servers, so the store counts them, in the same step that writes the record.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Literal

from .config import ProviderName
from .models import Session

LIVE_STOP_STATES = ("none", "pending", "failed")
"""Attempt stop states that may still cost money (and count against the budget)."""


class NotOwnerError(Exception):
    """Another server owns the call now, so this server must not write to it any more."""


def held_units(session: Session, *, starting: bool = False) -> int:
    """Provider attempts of a session that may still cost money, or the one it has reserved.

    Counts each attempt that is live or whose stop is not confirmed, not SDK sessions: a session
    that switched providers while an old attempt is still unstopped holds two units. ``starting``
    leaves out the reservation, for the start that is about to use it.
    """
    attempts = sum(attempt.stop_state in LIVE_STOP_STATES for attempt in session.attempts)
    reserved = not starting and (
        session.status == "starting"
        or (session.status == "active" and session.reconnect_until is not None)
    )
    return max(attempts, int(reserved))


def may_cost_money(session: Session) -> bool:
    """True for sessions ``list_active`` must return."""
    return session.status != "ended" or session.needs_cleanup


def never_opened(session: Session) -> bool:
    """True for an ended session whose Anam call nobody opened, as far as we know.

    It holds its place in the global budget until that is certain, but one of them must not lock
    its user out: starting, cancelling and starting again is normal. A call that turns up is
    stopped. A Tavus call without an id may well be running, so it counts.
    """
    unsettled = [a for a in session.attempts if a.stop_state not in ("confirmed", "abandoned")]
    return (
        session.status == "ended"
        and len(unsettled) == 1
        and unsettled[0].provider == "anam"
        and unsettled[0].provider_session_id is None
    )


@dataclass(frozen=True)
class Place:
    """Where a call is handled."""

    where: Literal["here", "taken", "elsewhere", "unknown"]
    """``taken``: here, since just now. ``unknown``: there is no such call."""
    server: str = ""
    """The owner when ``elsewhere``; the owner before, if any, when ``taken``."""


@dataclass(frozen=True)
class Remains:
    """The part of an unreadable record that says when to stop which provider calls."""

    deadline_at: datetime | None
    last_heartbeat_at: datetime | None
    running: tuple[tuple[ProviderName, str], ...]
    unnamed: bool
    """True when a call may run whose provider id was never reported."""


class SharedStore(ABC):
    """A :class:`~ixylor_persona.SessionStore` that also lets several servers share calls."""

    server_id: str
    """This server's name: new whenever it starts, so that forked processes differ."""
    unopened: Callable[[Session], bool] = staticmethod(never_opened)
    """Tells which sessions do not count against their user's limit; the server refines it."""

    @abstractmethod
    async def open(self, receive: Callable[[bytes], None]) -> None:
        """Join the other servers; ``receive`` gets every message sent to this one."""

    @abstractmethod
    async def leaving(self) -> None:
        """Stop taking over calls: this server is shutting down."""

    @abstractmethod
    async def close(self) -> None:
        """Leave the other servers."""

    @abstractmethod
    async def admit(
        self, session: Session, *, limit: int, user_limit: int | None
    ) -> Literal["user_session_limit", "budget_exceeded"] | None:
        """Insert a session owned by this server, unless it would exceed a limit."""

    @abstractmethod
    async def reserve(self, session: Session, *, limit: int) -> bool:
        """Save a session with a new attempt; ``False`` (nothing saved) above the limit."""

    @abstractmethod
    async def place(self, session_id: str, *, gone: str = "") -> Place:
        """Find the call's owner, and take it over when that server is gone.

        ``gone`` names a server that nobody hears: it does not have to be silent for the full
        time, only to have missed its last sign of life.
        """

    @abstractmethod
    async def own(self, session_id: str) -> bool:
        """True while this server owns the call."""

    @abstractmethod
    async def owned_elsewhere(self, session_id: str) -> bool:
        """True when another server owns the call; ``False`` when nobody does."""

    @abstractmethod
    async def token_hash(self, session_id: str) -> str | None:
        """Return the hash of the call's access token, without reading the whole record."""

    @abstractmethod
    async def take_calls(self) -> tuple[list[str], list[tuple[str, str]]]:
        """Return this server's active calls, after taking over those without a living owner.

        The second list names the calls taken over, each with its owner before.
        """

    @abstractmethod
    async def owned(self) -> list[str]:
        """Return the active calls this server owns, without taking any over."""

    @abstractmethod
    async def hand_over(self, session_ids: list[str]) -> list[str]:
        """Give up calls and wake a server that takes them; return those that stay here.

        All of them stay when no other server can be reached.
        """

    @abstractmethod
    def may_have_lost_calls(self) -> bool:
        """True when others were there and, for all we know, have taken this server's calls.

        That is so once this server could not renew its name for as long as it is good for.
        """

    @abstractmethod
    async def known(self, session_id: str) -> bool:
        """True while the store has a record of the session, readable or not."""

    @abstractmethod
    async def salvage(self, session_id: str) -> Remains | None:
        """Return what is needed to stop a call whose record this version cannot read."""

    @abstractmethod
    async def forget(self, session_id: str) -> None:
        """Take a session this version cannot read out of the active ones and the limits."""

    @abstractmethod
    async def send(self, server: str, message: bytes) -> bool:
        """Send to a server; ``False`` when nobody listens under that name."""

    @abstractmethod
    async def put(self, name: str, body: bytes) -> None:
        """Lay down a large body for another server, for a minute at most."""

    @abstractmethod
    async def fetch(self, name: str) -> bytes | None:
        """Return a body laid down by another server."""

    @abstractmethod
    async def drop(self, name: str) -> None:
        """Remove a body that is not needed any more."""

    @abstractmethod
    async def first(self, name: str, seconds: int) -> bool:
        """True for the first server that asks for ``name`` within this time."""
