"""Pass requests for a call to the server that owns it, and its answers back.

Messages are a line of JSON and, after it, raw bytes. They travel over the shared store, which may
lose one: the owner says that it accepted a request and, while it works, that it is still there.
Without that word the sender looks for the call's owner again, and a server that is gone loses
its calls to the sender.

The store is trusted. It carries the call's own access token, never the brain secret: the server
that received a brain request checks it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from collections import OrderedDict
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
from typing import Any

from fastapi.responses import Response, StreamingResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from ._shared import NotOwnerError, SharedStore

_log = logging.getLogger("ixylor_persona.relay")

RELAYED = "ixylor_persona.relayed"
"""Key in the ASGI scope of a request that another server passed on."""

_FIND_SECONDS = 20.0
"""Longest search for a call's owner: long enough for one that crashed to count as gone."""
_ACCEPT_SECONDS = 2.0
_BUSY_SECONDS = 2.0
_SILENCE_SECONDS = 6.0
"""A server that says nothing for this long, although it accepted a request, is gone."""
_RETRY_SECONDS = 0.3
_UNHEARD = 3
"""Messages in a row that nobody received before a server counts as gone."""
_REMEMBERED = 2000
_INLINE_BYTES = 32 * 1024
"""Larger bodies are laid down in the store: Redis cuts off a listener with too much waiting."""
_MAX_LARGE = 4
"""Large bodies of one call that one server passes on at a time."""


class OwnerUnavailableError(RuntimeError):
    """The server that runs the call did not answer, and the call could not be taken over."""

    def __init__(self) -> None:
        super().__init__("The server that runs this call does not answer.")


class _Lost(Exception):
    """An accepted request whose answer stopped."""


def _pack(header: Mapping[str, object], body: bytes = b"") -> bytes:
    return json.dumps(header, separators=(",", ":")).encode() + b"\n" + body


class _Answer:
    """The messages that answer one request, in order."""

    def __init__(self) -> None:
        self._queue: asyncio.Queue[tuple[dict[str, Any], bytes]] = asyncio.Queue()
        self._first: tuple[dict[str, Any], bytes] | None = None
        self._next = 0

    def add(self, header: dict[str, Any], body: bytes) -> None:
        self._queue.put_nowait((header, body))

    async def accepted(self) -> bool | None:
        """True when the owner took the request, False when it is not the owner, else ``None``."""
        try:
            async with asyncio.timeout(_ACCEPT_SECONDS):
                self._first = await self._queue.get()
            # The word itself may be lost: an answer says the same.
            return bool(self._first[0]["kind"] != "moved")
        except TimeoutError:
            return None

    async def next(self) -> tuple[dict[str, Any], bytes]:
        """Return the next part of the answer; raise :class:`_Lost` when it will not come."""
        while True:
            if self._first is not None:
                (header, body), self._first = self._first, None
            else:
                try:
                    async with asyncio.timeout(_SILENCE_SECONDS):
                        header, body = await self._queue.get()
                except TimeoutError:
                    raise _Lost from None
            if header["kind"] in ("busy", "accepted"):
                continue
            number = header.get("n", self._next)
            if number < self._next:
                continue  # sent twice
            if header["kind"] == "failed" or number > self._next:
                raise _Lost  # it broke off, or a part is missing
            self._next += 1
            return header, body


class _RelayedStream(StreamingResponse):
    """A streamed answer that tells the owner when its reader has gone."""

    def __init__(
        self, parts: AsyncIterator[bytes], leave: Callable[[], Awaitable[None]], **options: Any
    ) -> None:
        super().__init__(parts, **options)
        self._leave = leave

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await asyncio.shield(self._leave())


class Relay:
    """One server's side of the exchange, both as sender and as owner."""

    def __init__(
        self,
        store: SharedStore,
        app: ASGIApp,
        *,
        brain_secret: str,
        run: Callable[[str, dict[str, Any]], Awaitable[object]],
        taken: Callable[[str], None],
        lost: Callable[[str], None],
        look: Callable[[bool], None],
    ) -> None:
        """Serve passed-on requests with ``app``, and calls of server methods with ``run``.

        ``taken`` hears of calls this server took over, ``lost`` of calls it lost to another.
        ``look`` is asked to look for calls without a server, or, with ``True``, whether this
        one still owns the calls it is working on.
        """
        self.store = store
        self._app = app
        self._brain_secret = brain_secret
        self._run = run
        self._taken = taken
        self._lost = lost
        self._look = look
        self._large: dict[str, tuple[asyncio.Semaphore, int]] = {}
        self._answers: dict[str, _Answer] = {}
        self._serving: dict[str, asyncio.Event] = {}
        self._seen: OrderedDict[str, None] = OrderedDict()
        self._tasks: set[asyncio.Task[None]] = set()

    def receive(self, message: bytes) -> None:
        """Handle one message sent to this server."""
        line, _, body = message.partition(b"\n")
        header: dict[str, Any] = json.loads(line)
        kind, name = header["kind"], header.get("id", "")
        if kind in ("http", "method"):
            self._spawn(self._serve(header, body))
        elif kind == "gone":
            if (event := self._serving.get(name)) is not None:
                event.set()
        elif kind == "took":
            self._lost(header["sid"])
        elif kind in ("take", "again"):
            self._look(kind == "again")
        elif (answer := self._answers.get(name)) is not None:
            answer.add(header, body)

    def _spawn(self, work: Any) -> None:
        task = asyncio.create_task(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def close(self) -> None:
        """Stop serving other servers."""
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)

    async def announce(self, sid: str, before: str) -> None:
        """Tell the application, and the owner before if it still runs, that the call moved."""
        self._taken(sid)
        if before:
            await self.store.send(before, _pack({"kind": "took", "sid": sid}))

    # Sending

    async def here(self, sid: str) -> bool:
        """True when this server handles the call, also because its owner is gone."""
        place = await self.store.place(sid)
        if place.where == "taken":
            await self.announce(sid, place.server)
        return place.where in ("here", "taken")

    async def _ask(
        self, sid: str, header: Mapping[str, object], body: bytes = b""
    ) -> tuple[str, str, _Answer] | None:
        """Have the call's owner accept a request; ``None`` when that is this server.

        A call nobody knows is handled here too: the usual checks refuse it.
        """
        name = uuid.uuid4().hex
        header = {**header, "id": name, "sid": sid, "from": self.store.server_id}
        large = len(body) > _INLINE_BYTES
        message = _pack({**header, "large": large}, b"" if large else body)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + _FIND_SECONDS
        unheard: dict[str, int] = {}
        gone = ""
        answer = self._answers[name] = _Answer()
        accepted = False
        try:
            while True:
                place = await self.store.place(sid, gone=gone)
                if place.where == "taken":
                    await self.announce(sid, place.server)
                if place.where != "elsewhere":
                    return None
                if large:
                    await self.store.put(name, body)
                if await self.store.send(place.server, message):
                    unheard.pop(place.server, None)
                    accepted = bool(await answer.accepted())
                    if accepted:
                        return name, place.server, answer
                else:
                    # Its connection is closed, so its process has ended or lost Redis.
                    unheard[place.server] = unheard.get(place.server, 0) + 1
                    if unheard[place.server] >= _UNHEARD:
                        gone = place.server
                if loop.time() >= deadline:
                    raise OwnerUnavailableError
                await asyncio.sleep(_RETRY_SECONDS)
        finally:
            if not accepted:
                self._answers.pop(name, None)
                if large:
                    await self.store.drop(name)

    async def _finish(self, name: str, owner: str) -> None:
        """Forget a request; the owner may still be answering it."""
        self._answers.pop(name, None)
        try:
            await self.store.send(owner, _pack({"kind": "gone", "id": name}))
        except Exception as exc:  # noqa: BLE001 - the owner notices the silence of a dead store itself
            _failed("relay.gone_not_sent", exc)

    @asynccontextmanager
    async def _place(self, sid: str) -> AsyncIterator[None]:
        places, users = self._large.get(sid, (asyncio.Semaphore(_MAX_LARGE), 0))
        self._large[sid] = (places, users + 1)
        try:
            async with places:
                yield
        finally:
            places, users = self._large[sid]
            if users <= 1:
                del self._large[sid]
            else:
                self._large[sid] = (places, users - 1)

    async def request(
        self, sid: str, path: str, headers: Mapping[str, str], body: bytes
    ) -> Response | None:
        """Return the owner's answer to a request, or ``None`` when it belongs here."""
        header = {"kind": "http", "path": path, "headers": dict(headers)}
        if len(body) > _INLINE_BYTES:
            async with self._place(sid):
                asked = await self._ask(sid, header, body)
        else:
            asked = await self._ask(sid, header, body)
        if asked is None:
            return None
        name, owner, answer = asked
        streaming = False
        try:
            head, _ = await answer.next()
            options = {"status_code": head["status"], "headers": head["headers"]}
            if head["headers"].get("content-type", "").startswith("text/event-stream"):
                streaming = True

                async def parts() -> AsyncIterator[bytes]:
                    try:
                        while (part := await answer.next())[0]["kind"] != "end":
                            yield part[1]
                    except _Lost:
                        # What was said is said. The next request finds a new owner.
                        _log.error("relay.answer_lost", extra=_extra("relay.answer_lost", sid))

                return _RelayedStream(parts(), lambda: self._finish(name, owner), **options)
            content = b""
            while (part := await answer.next())[0]["kind"] != "end":
                content += part[1]
            return Response(content, **options)
        except _Lost:
            _log.error("relay.answer_lost", extra=_extra("relay.answer_lost", sid))
            raise OwnerUnavailableError from None
        finally:
            if not streaming:
                await asyncio.shield(self._finish(name, owner))

    async def method(self, sid: str, method: str, **values: object) -> tuple[object] | None:
        """Return the result of a server method run by the owner, or ``None`` when it is this one."""
        asked = await self._ask(sid, {"kind": "method", "method": method, "values": values})
        if asked is None:
            return None
        name, owner, answer = asked
        try:
            header, _ = await answer.next()
            return (header["result"],)
        except _Lost:
            raise OwnerUnavailableError from None
        finally:
            await asyncio.shield(self._finish(name, owner))

    # Serving

    async def _serve(self, header: dict[str, Any], body: bytes) -> None:
        name, sender, sid = header["id"], header["from"], header["sid"]

        async def reply(kind: str, content: bytes = b"", **details: object) -> None:
            await self.store.send(sender, _pack({"kind": kind, "id": name, **details}, content))

        repeated = name in self._seen
        self._seen[name] = None
        if len(self._seen) > _REMEMBERED:
            self._seen.popitem(last=False)
        if repeated:  # our word that we accepted it was lost
            await reply("accepted")
            return
        gone = self._serving[name] = asyncio.Event()
        busy: asyncio.Task[None] | None = None
        try:
            if not await self.store.own(sid):
                del self._seen[name]  # it may become ours before it is sent again
                await reply("moved")
                return
            if header.get("large"):
                found = await self.store.fetch(name)
                await self.store.drop(name)
                if found is None:
                    raise _Lost
                body = found
            await reply("accepted")

            async def say_busy() -> None:
                while True:
                    await asyncio.sleep(_BUSY_SECONDS)
                    try:
                        await reply("busy")
                    except Exception as exc:  # noqa: BLE001 - the next one may get through
                        _failed("relay.busy_not_sent", exc, sid)

            busy = asyncio.create_task(say_busy())
            if header["kind"] == "method":
                await reply("result", n=0, result=await self._run(header["method"], header))
            else:
                await self._answer(header, body, gone, reply)
        except Exception as exc:  # noqa: BLE001 - one bad request must not stop the others
            if not isinstance(exc, NotOwnerError):
                _failed("relay.request_failed", exc, sid)
            try:
                await reply("failed")
            except Exception as reply_exc:  # noqa: BLE001 - the sender notices the silence
                _failed("relay.request_failed", reply_exc, sid)
        finally:
            if busy is not None:
                busy.cancel()
                await asyncio.gather(busy, return_exceptions=True)
            self._serving.pop(name, None)

    async def _answer(
        self,
        header: dict[str, Any],
        body: bytes,
        gone: asyncio.Event,
        reply: Callable[..., Awaitable[None]],
    ) -> None:
        path: str = header["path"]
        headers = [(k.encode("latin-1"), v.encode("latin-1")) for k, v in header["headers"].items()]
        if path.startswith("/brain/"):
            headers.append((b"authorization", b"Bearer " + self._brain_secret.encode()))
        scope: Scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "root_path": "",
            "query_string": b"",
            "headers": headers,
            "client": None,
            "server": None,
            RELAYED: True,
        }
        delivered = False
        parts = 0

        async def receive() -> Message:
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": body, "more_body": False}
            await gone.wait()
            return {"type": "http.disconnect"}

        async def send(message: Message) -> None:
            nonlocal parts
            if message["type"] == "http.response.start":
                names = {k.decode("latin-1"): v.decode("latin-1") for k, v in message["headers"]}
                await reply("head", n=parts, status=message["status"], headers=names)
                parts += 1
                return
            if message.get("body"):
                await reply("body", message["body"], n=parts)
                parts += 1
            if not message.get("more_body"):
                await reply("end", n=parts)
                parts += 1

        await self._app(scope, receive, send)


def _extra(event: str, sid: str | None) -> dict[str, object]:
    return {"event": event, "session_id": sid, "provider": None, "attempt": None}


def _failed(event: str, exc: BaseException, sid: str | None = None) -> None:
    _log.error(event, extra={**_extra(event, sid), "error_class": type(exc).__name__})
