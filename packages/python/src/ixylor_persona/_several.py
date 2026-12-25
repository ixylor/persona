"""Notice that several servers run without a store that lets them work together.

Each server then has its own calls, limits and watchdog, and a request that reaches the wrong one
fails. That looks like random trouble, so the SDK says it loudly as soon as it can prove it.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import re
import secrets
import sys
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime, timedelta

_log = logging.getLogger("ixylor_persona")
_WARN_AGAIN = timedelta(minutes=10)
_START_MARGIN_SECONDS = 5
"""Calls this close to our own start may come from the process we replaced."""
_ADVICE = (
    "Without a shared store each server has its own calls and limits: requests that reach the "
    "wrong server fail, limits are multiplied, and abandoned calls can go on costing money. "
    "Run one server process, or pass store=RedisStore(...) from ixylor_persona.redis. "
    "See https://ixylor-persona.vercel.app/docs/several-servers"
)


class SessionIds:
    """Make session ids that show which server made them, and when.

    ``ps_`` and 26 hex digits: 8 for the time, 4 for the server, 8 random and 6 that only a holder
    of the deployment's secret can make. The last ones keep strangers, and other deployments that
    use the same provider account, from causing a warning. Access never depends on the id.
    """

    def __init__(self, secret: str, clock: Callable[[], datetime]) -> None:
        self._key = hashlib.sha256(b"ixylor-persona session ids\0" + secret.encode()).digest()
        self._clock = clock
        self.start()

    def start(self) -> None:
        """Begin as a new server: a process may have been forked after it was set up."""
        self._server = secrets.token_hex(2)
        self._started = self._clock().timestamp()

    def _check(self, body: str) -> str:
        return hmac.digest(self._key, body.encode(), "sha256").hex()[:6]

    def new(self) -> str:
        """Return a new session id."""
        now = int(self._clock().timestamp()) & 0xFFFFFFFF
        body = f"{now:08x}{self._server}{secrets.token_hex(4)}"
        return f"ps_{body}{self._check(body)}"

    def from_other_server(self, sid: str) -> bool:
        """True when a server of this deployment made the id while this one was running."""
        body, check = sid[3:23], sid[23:]
        return (
            body[8:12] != self._server
            and int(body[:8], 16) > self._started + _START_MARGIN_SECONDS
            and hmac.compare_digest(check, self._check(body))
        )


def configured_workers(argv: Sequence[str], environ: Mapping[str, str]) -> int:
    """Return how many processes the web server was told to start, as far as that shows.

    Worker processes keep the command line of the one that started them.
    """
    line = " ".join(argv)
    option = re.search(r"(?:^|\s)--workers[=\s]\s*(\d+)", line)
    if option is None and argv and "gunicorn" in argv[0]:
        option = re.search(r"(?:^|\s)-w\s*(\d+)", line)
    found = (
        option.group(1)
        if option
        else environ.get("UVICORN_WORKERS") or environ.get("WEB_CONCURRENCY") or ""
    )
    return int(found) if found.isdecimal() else 1


class SeveralServersWarning:
    """Log ``cluster.no_shared_store`` on proof, and again while the proof keeps coming."""

    def __init__(self, ids: SessionIds, clock: Callable[[], datetime]) -> None:
        self._ids = ids
        self._clock = clock
        self._last: datetime | None = None

    def check_start(self) -> None:
        """Begin as a new server, and warn at once when it was started as one of several."""
        self._ids.start()
        workers = configured_workers(sys.argv, os.environ)
        if workers > 1:
            self._warn(f"This server is started with {workers} worker processes.", "workers")

    def check(self, sid: str) -> None:
        """Warn when a call that came up here was started by another running server."""
        if self._ids.from_other_server(sid):
            self._warn("Another server of this deployment is running calls too.", "session")

    def _warn(self, found: str, reason: str) -> None:
        now = self._clock()
        if self._last is not None and now - self._last < _WARN_AGAIN:
            return
        self._last = now
        _log.warning(
            "SEVERAL SERVERS WITHOUT A SHARED STORE. %s %s",
            found,
            _ADVICE,
            extra={"event": "cluster.no_shared_store", "reason": reason},
        )
