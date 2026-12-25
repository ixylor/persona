"""Run calls on several servers, with Redis between them.

Pass a :class:`RedisStore` to :class:`~ixylor_persona.PersonaServer` when more than one server
process answers requests. With a single one, the store in memory is enough. Needs
``pip install 'ixylor-persona[redis]'``.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import uuid
from collections.abc import Callable
from dataclasses import fields
from datetime import datetime
from functools import cache
from typing import Any, Literal, TypeVar, cast

from pydantic import ValidationError

try:
    import redis.asyncio as aioredis
    from redis.exceptions import RedisError
except ImportError as exc:  # pragma: no cover - depends on the installation
    raise ImportError(
        "RedisStore needs Redis support: pip install 'ixylor-persona[redis]'"
    ) from exc

from ._shared import (
    LIVE_STOP_STATES,
    NotOwnerError,
    Place,
    Remains,
    SharedStore,
    held_units,
    may_cost_money,
)
from .config import Persona
from .models import (
    Attempt,
    PendingCommit,
    PendingLine,
    Session,
    TranscriptTurn,
    _AttemptGrant,
)
from .store import _MAX_RUNTIME_PALS

_log = logging.getLogger(__name__)

_ECHO = b'{"kind":"echo"}\n'
"""A server sends this to itself to know that it can be reached."""
_LISTENING_AGAIN = b'{"kind":"again"}\n'
_WAKE = b'{"kind":"take"}\n'

_ALIVE_SECONDS = 10
"""A server that has not renewed its name for this long is gone."""
_RENEW_SECONDS = 3.0
_MISSED_MS = int((_ALIVE_SECONDS - _RENEW_SECONDS - 1.5) * 1000)
"""A name with less time left than this was not renewed when it should have been."""
_DEAF_SECONDS = 5.0
"""A server that did not hear its own messages for this long opens its channel again."""
_COMMAND_SECONDS = 5.0
_RECONNECT_SECONDS = 0.5
_BODY_SECONDS = 60
_CONNECTIONS = 60
_PARALLEL = 40
"""Session commands at a time: a client of the application may have few connections."""
_KEPT_TURNS = 500
"""Brain turns, and other turns, kept of each session."""
_MIN_TTL_SECONDS = 2 * 3600
"""Records must outlive the longest call and the clean-up after it."""

# Every write names the server that writes. Redis runs a script in one step, so a server that lost
# a call, for example after it was paused, can never change it any more.

_SAVE = """
local prefix, me, sid = ARGV[1], ARGV[2], ARGV[3]
local record, ttl, active, units = ARGV[4], ARGV[5], ARGV[6] == '1', tonumber(ARGV[7])
local user, unopened = ARGV[8], ARGV[9]
local limit, user_limit, create = tonumber(ARGV[10]), tonumber(ARGV[11]), ARGV[12] == '1'
local owner_key = prefix .. 'owner:' .. sid
local user_key = prefix .. 'user:' .. user
if not create and redis.call('GET', owner_key) ~= me then return 'moved' end
if user_limit >= 0 and user ~= '' then
  local calls, waiting = 0, 0
  local all = redis.call('HGETALL', user_key)
  for i = 1, #all, 2 do
    if all[i] ~= sid then  -- it is there already when the script is sent again
      calls = calls + 1
      if all[i + 1] == '1' then waiting = 1 end
    end
  end
  if calls - waiting >= user_limit then return 'user_limit' end
end
if limit >= 0 then
  local held = units
  local all = redis.call('HGETALL', prefix .. 'units')
  for i = 1, #all, 2 do
    if all[i] ~= sid then held = held + tonumber(all[i + 1]) end
  end
  if held > limit then return 'limit' end
end
redis.call('SET', prefix .. 'session:' .. sid, record, 'EX', ttl)
redis.call('SET', owner_key, me, 'EX', ttl)
if ARGV[13] ~= '' then redis.call('SET', prefix .. 'token:' .. sid, ARGV[13], 'EX', ttl) end
for _, kind in ipairs({'brain', 'other', 'count'}) do
  redis.call('EXPIRE', prefix .. 'turns:' .. kind .. ':' .. sid, ttl)
end
for i = 14, #ARGV do redis.call('SET', prefix .. 'provider:' .. ARGV[i], sid, 'EX', ttl) end
if active then
  redis.call('SADD', prefix .. 'active', sid)
  redis.call('HSET', prefix .. 'units', sid, units)
  if user ~= '' then
    redis.call('HSET', prefix .. 'users', sid, user)
    redis.call('HSET', user_key, sid, unopened)
  end
else
  redis.call('SREM', prefix .. 'active', sid)
  redis.call('HDEL', prefix .. 'units', sid)
  redis.call('HDEL', prefix .. 'users', sid)
  if user ~= '' then redis.call('HDEL', user_key, sid) end
end
return 'ok'
"""

_APPEND = """
local prefix, me, sid, turn = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local kind, keep, ttl = ARGV[5], tonumber(ARGV[6]), ARGV[7]
if redis.call('EXISTS', prefix .. 'session:' .. sid) == 0 then return 'unknown' end
if redis.call('GET', prefix .. 'owner:' .. sid) ~= me then return 'moved' end
local list = prefix .. 'turns:' .. kind .. ':' .. sid
local count_key = prefix .. 'turns:count:' .. sid
local last = redis.call('LINDEX', list, -1)
if last and string.sub(last, string.find(last, ' ', 1, true) + 1) == turn then return 'ok' end
redis.call('RPUSH', list, redis.call('INCR', count_key) .. ' ' .. turn)
redis.call('LTRIM', list, -keep, -1)
redis.call('EXPIRE', list, ttl)
redis.call('EXPIRE', count_key, ttl)
return 'ok'
"""
# The client may send a script again after a lost answer. A turn carries a random id, so the same
# text said twice is kept twice, and one that was sent twice is not.

_PLACE = """
local prefix, me, sid, gone, ttl = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local missed = tonumber(ARGV[6])
if redis.call('EXISTS', prefix .. 'session:' .. sid) == 0 then return {'unknown', ''} end
local owner_key = prefix .. 'owner:' .. sid
local owner = redis.call('GET', owner_key)
if owner == me then return {'here', ''} end
if owner then
  local left = redis.call('PTTL', prefix .. 'server:' .. owner)
  if left >= 0 and (owner ~= gone or left >= missed) then return {'elsewhere', owner} end
end
redis.call('SET', owner_key, me, 'EX', ttl)
return {'taken', owner or ''}
"""

_TAKE = """
local prefix, me, ttl = ARGV[1], ARGV[2], ARGV[3]
local mine, taken = {}, {}
for _, sid in ipairs(redis.call('SMEMBERS', prefix .. 'active')) do
  if redis.call('EXISTS', prefix .. 'session:' .. sid) == 0 then
    redis.call('SREM', prefix .. 'active', sid)
    redis.call('HDEL', prefix .. 'units', sid)
    local user = redis.call('HGET', prefix .. 'users', sid)
    if user then redis.call('HDEL', prefix .. 'user:' .. user, sid) end
    redis.call('HDEL', prefix .. 'users', sid)
  else
    local owner_key = prefix .. 'owner:' .. sid
    local owner = redis.call('GET', owner_key)
    if owner == me then
      mine[#mine + 1] = sid
    elseif not owner or redis.call('EXISTS', prefix .. 'server:' .. owner) == 0 then
      redis.call('SET', owner_key, me, 'EX', ttl)
      mine[#mine + 1] = sid
      taken[#taken + 1] = sid
      taken[#taken + 1] = owner or ''
    end
  end
end
return {mine, taken}
"""

_RENEW = """
local prefix, me, state, alive = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
redis.call('SET', prefix .. 'server:' .. me, state, 'EX', alive)
redis.call('SADD', prefix .. 'servers', me)
local others = 0
for _, id in ipairs(redis.call('SMEMBERS', prefix .. 'servers')) do
  local found = redis.call('GET', prefix .. 'server:' .. id)
  if not found then
    redis.call('SREM', prefix .. 'servers', id)
  elseif id ~= me and found == 'up' then
    others = others + 1
  end
end
return others
"""

_HAND_OVER = """
local prefix, me, missed, wake = ARGV[1], ARGV[2], tonumber(ARGV[3]), ARGV[4]
local mine = {}
for i = 5, #ARGV do
  local owner = redis.call('GET', prefix .. 'owner:' .. ARGV[i])
  if not owner or owner == me then mine[#mine + 1] = ARGV[i] end
end
if #mine == 0 then return {} end
for _, id in ipairs(redis.call('SMEMBERS', prefix .. 'servers')) do
  local name = prefix .. 'server:' .. id
  if id ~= me and redis.call('GET', name) == 'up' and redis.call('PTTL', name) >= missed
    and redis.call('PUBLISH', prefix .. 'to:' .. id, wake) > 0 then
    for _, sid in ipairs(mine) do redis.call('DEL', prefix .. 'owner:' .. sid) end
    return {}
  end
end
return mine
"""

_FORGET = """
local prefix, me, sid = ARGV[1], ARGV[2], ARGV[3]
if redis.call('GET', prefix .. 'owner:' .. sid) ~= me then return 0 end
redis.call('SREM', prefix .. 'active', sid)
redis.call('HDEL', prefix .. 'units', sid)
local user = redis.call('HGET', prefix .. 'users', sid)
if user then redis.call('HDEL', prefix .. 'user:' .. user, sid) end
redis.call('HDEL', prefix .. 'users', sid)
return 1
"""

_SAVE_PAL = """
local prefix, digest, pal, keep = ARGV[1], ARGV[2], ARGV[3], tonumber(ARGV[4])
redis.call('HSET', prefix .. 'pals', digest, pal)
redis.call('ZADD', prefix .. 'pals:used', redis.call('INCR', prefix .. 'pals:count'), digest)
local extra = redis.call('ZCARD', prefix .. 'pals:used') - keep
if extra > 0 then
  for _, old in ipairs(redis.call('ZRANGE', prefix .. 'pals:used', 0, extra - 1)) do
    redis.call('HDEL', prefix .. 'pals', old)
    redis.call('ZREM', prefix .. 'pals:used', old)
  end
end
return 'ok'
"""

_Record = TypeVar("_Record", Attempt, PendingCommit, PendingLine, Session, TranscriptTurn)


def _plain(value: object) -> object:
    if isinstance(value, datetime):
        return value.isoformat()
    raise TypeError(f"{type(value).__name__} is not a JSON value")


def _dump(record: _Record, *skip: str) -> dict[str, object]:
    return {f.name: getattr(record, f.name) for f in fields(record) if f.name not in skip}


@cache
def _dates(kind: Any) -> dict[str, bool]:
    """Fields of a record, and whether each holds a date."""
    return {f.name: str(f.type).startswith("datetime") for f in fields(kind)}


def _load(kind: type[_Record], data: dict[str, Any]) -> _Record:
    """Build a record, leaving out fields a newer version added and dates as text."""
    known = _dates(cast(Any, kind))
    values = {
        name: datetime.fromisoformat(value) if value is not None and known[name] else value
        for name, value in data.items()
        if name in known
    }
    return cast(_Record, cast(Any, kind)(**values))


def _check_json(name: str, value: object) -> None:
    """Refuse what would come back as something else, for example a date or a tuple."""
    try:
        same = json.loads(json.dumps(value)) == value
    except (TypeError, ValueError):
        same = False
    if not same:
        raise TypeError(f"RedisStore keeps JSON values only, and {name} holds something else")


def _bytes(value: object) -> bytes:
    # A browser can send half a surrogate pair, which JSON allows and UTF-8 does not.
    text = json.dumps(value, default=_plain, ensure_ascii=False)
    return text.encode("utf-8", "surrogatepass")


def _persona(data: dict[str, Any]) -> Persona:
    """Read a persona, without the settings of a later version that this one does not know."""
    context = {"injected_providers": set((data.get("failover") or {}).get("order") or ())}
    dropped: set[str] = set()
    while True:
        try:
            persona = Persona.model_validate(data, context=context)
            if dropped:
                _log.warning(
                    "cluster.settings_dropped",
                    extra={"event": "cluster.settings_dropped", "settings": sorted(dropped)},
                )
            return persona
        except ValidationError as exc:
            before = json.dumps(data, sort_keys=True)
            for error in exc.errors(include_context=False, include_url=False):
                *path, last = error["loc"] or ("",)
                parent: Any = data
                for step in path:
                    parent = parent.get(step) if isinstance(parent, dict) else None
                if isinstance(parent, dict) and last in parent:
                    del parent[last]
                    dropped.add(".".join(map(str, error["loc"])))
            if json.dumps(data, sort_keys=True) == before:
                raise


def _encode(session: Session) -> bytes:
    _check_json("the result of authorize", session.auth)
    _check_json("metadata", session.metadata)
    _check_json("the persona's metadata", session.persona.metadata)
    data = _dump(session, "history", "persona", "attempts", "grants", "ptt_commits", "lines")
    data["persona"] = session.persona.model_dump(mode="json", warnings=False)
    data["attempts"] = [_dump(attempt) for attempt in session.attempts]
    data["grants"] = {name: grant.model_dump(mode="json") for name, grant in session.grants.items()}
    data["ptt_commits"] = [_dump(commit) for commit in session.ptt_commits]
    data["lines"] = [_dump(line) for line in session.lines]
    return _bytes(data)


def _decode(raw: bytes, turns: list[bytes]) -> Session:
    data: dict[str, Any] = json.loads(raw)
    data["persona"] = _persona(data["persona"])
    data["attempts"] = [_load(Attempt, item) for item in data["attempts"]]
    data["grants"] = {k: _AttemptGrant.model_validate(v) for k, v in data["grants"].items()}
    data["ptt_commits"] = [_load(PendingCommit, item) for item in data["ptt_commits"]]
    data["lines"] = [_load(PendingLine, item) for item in data["lines"]]
    if (request := data.get("_failover_request")) is not None:
        data["_failover_request"] = tuple(request)
    numbered = sorted((int(n), turn) for n, _, turn in (item.partition(b" ") for item in turns))
    data["history"] = [_load(TranscriptTurn, json.loads(turn)) for _, turn in numbered]
    return _load(Session, data)


def _user(session: Session) -> str:
    """Name of the session's user in Redis: a hash, so user ids do not appear in key names."""
    user_id = session.auth.get("user_id") if session.auth is not None else None
    return (
        hashlib.sha256(user_id.encode("utf-8", "surrogatepass")).hexdigest()
        if isinstance(user_id, str)
        else ""
    )


class RedisStore(SharedStore):
    """Session store in Redis, for calls that run on several servers.

    Requests for a call may reach any server: each call has an owner, and the others pass its
    requests on. ``max_concurrent_sessions`` and ``max_sessions_per_user`` count the calls of all
    servers. A call moves to another server when its own stops or crashes.

    Redis holds the conversations of the last day and the access data of running calls. Use a
    password and TLS (``rediss://``), and one ``namespace`` for each deployment.
    """

    def __init__(
        self,
        url: str | None = None,
        *,
        client: aioredis.Redis | None = None,
        namespace: str = "ixylor-persona",
        ttl_seconds: int = 86400,
    ) -> None:
        """Use the Redis at ``url``, or your own ``client`` without ``decode_responses``.

        ``ttl_seconds`` is how long a session is kept after its last change, at least two hours.
        Redis Cluster is not supported.
        """
        if (url is None) == (client is None):
            raise ValueError("RedisStore needs either a url or a client")
        if not namespace or any(c.isspace() for c in namespace):
            raise ValueError("namespace must be a name without spaces")
        if ttl_seconds < _MIN_TTL_SECONDS:
            raise ValueError(f"ttl_seconds must be at least {_MIN_TTL_SECONDS}")
        self._owns_client = client is None
        if client is None:
            # Requests wait for a connection: the usual pool refuses them above its limit.
            pool = aioredis.BlockingConnectionPool.from_url(
                cast(str, url),
                max_connections=_CONNECTIONS,
                timeout=_COMMAND_SECONDS,
                socket_connect_timeout=5,
                socket_timeout=5,
                health_check_interval=15,
            )
            client = aioredis.Redis(connection_pool=pool)
        elif client.connection_pool.connection_kwargs.get("decode_responses"):
            raise ValueError("RedisStore needs a client without decode_responses")
        self._redis = client
        self._prefix = f"{namespace}:"
        self._ttl = ttl_seconds
        self.server_id = uuid.uuid4().hex
        self._state = "up"
        self._slots = asyncio.Semaphore(_PARALLEL)
        self._heard = 0.0
        self._renewed = 0.0
        self._others = 0
        """Other servers that were up when this one last renewed its name."""
        self._tasks: set[asyncio.Task[None]] = set()
        self._scripts = {
            source: client.register_script(source)
            for source in (
                _SAVE,
                _APPEND,
                _PLACE,
                _TAKE,
                _RENEW,
                _HAND_OVER,
                _FORGET,
                _SAVE_PAL,
            )
        }

    async def _limited(self, command: Any) -> Any:
        async with self._slots:
            return await command

    async def _run(self, script: str, *args: object) -> Any:
        async with self._slots:
            return await self._scripts[script](args=[self._prefix, *args])  # type: ignore[list-item]

    async def _save(
        self, session: Session, *, limit: int = -1, user_limit: int = -1, create: bool = False
    ) -> str:
        providers = {a.provider_session_id for a in session.attempts if a.provider_session_id}
        answer = await self._run(
            _SAVE,
            self.server_id,
            session.id,
            _encode(session),
            self._ttl,
            int(may_cost_money(session)),
            held_units(session),
            _user(session),
            int(self.unopened(session)),
            limit,
            user_limit,
            int(create),
            session.client_token_hash or "",
            *sorted(providers),
        )
        if answer == b"moved":
            raise NotOwnerError(session.id)
        return cast(bytes, answer).decode()

    async def create(self, session: Session) -> None:
        """Insert a session; this server owns it."""
        await self._save(session, create=True)

    async def admit(
        self, session: Session, *, limit: int, user_limit: int | None
    ) -> Literal["user_session_limit", "budget_exceeded"] | None:
        """Insert a session, unless it would exceed the limits across all servers."""
        answer = await self._save(
            session,
            limit=limit,
            user_limit=-1 if user_limit is None else user_limit,
            create=True,
        )
        if answer == "user_limit":
            return "user_session_limit"
        return "budget_exceeded" if answer == "limit" else None

    async def reserve(self, session: Session, *, limit: int) -> bool:
        """Save a session with a new attempt, unless that exceeds the limit."""
        return await self._save(session, limit=limit) == "ok"

    async def update(self, session: Session) -> None:
        """Save session state, without its history."""
        await self._save(session)

    def _read(self, pipe: aioredis.client.Pipeline, session_id: str) -> None:
        pipe.get(f"{self._prefix}session:{session_id}")
        for kind in ("brain", "other"):
            pipe.lrange(f"{self._prefix}turns:{kind}:{session_id}", 0, -1)

    async def get(self, session_id: str) -> Session | None:
        """Get a copy of a session with its history."""
        async with self._slots, self._redis.pipeline(transaction=True) as pipe:
            self._read(pipe, session_id)
            record, brain, other = await pipe.execute()
        return _decode(record, brain + other) if record is not None else None

    async def append_turn(self, session_id: str, turn: TranscriptTurn) -> None:
        """Append a turn, retaining 500 brain turns and 500 reconciliation turns."""
        data = {**_dump(turn), "id": uuid.uuid4().hex}
        answer = await self._run(
            _APPEND,
            self.server_id,
            session_id,
            _bytes(data),
            "brain" if turn.source == "brain" else "other",
            _KEPT_TURNS,
            self._ttl,
        )
        if answer == b"unknown":
            raise KeyError(session_id)
        if answer == b"moved":
            raise NotOwnerError(session_id)

    async def find_by_provider_session(self, provider_session_id: str) -> Session | None:
        """Find a session by provider conversation id."""
        sid = await self._limited(self._redis.get(f"{self._prefix}provider:{provider_session_id}"))
        return await self.get(cast(bytes, sid).decode()) if sid is not None else None

    async def list_active(self) -> list[Session]:
        """Return the sessions of all servers that may still cost money."""
        sids = await self._limited(self._redis.smembers(f"{self._prefix}active"))
        if not sids:
            return []
        async with self._redis.pipeline(transaction=False) as pipe:
            for sid in sids:
                self._read(pipe, sid.decode())
            found = await pipe.execute()
        sessions = []
        for sid, record, brain, other in zip(
            sids, found[::3], found[1::3], found[2::3], strict=True
        ):
            if record is None:
                continue
            try:
                sessions.append(_decode(record, brain + other))
            except (ValueError, TypeError, KeyError) as exc:
                self._log("cluster.unreadable_record", exc, session_id=sid.decode())
        return sorted(sessions, key=lambda session: session.created_at)

    async def load_tavus_pals(self) -> dict[str, str]:
        """Read the content hashes and IDs of cached runtime Tavus PALs."""
        pals = await self._limited(self._redis.hgetall(f"{self._prefix}pals"))
        return {digest.decode(): pal.decode() for digest, pal in pals.items()}

    async def save_tavus_pal(self, digest: str, pal_id: str) -> None:
        """Record a runtime PAL use and retain the most recent 128 entries."""
        await self._run(_SAVE_PAL, digest, pal_id, _MAX_RUNTIME_PALS)

    # Several servers

    async def _renew(self) -> None:
        async with asyncio.timeout(_COMMAND_SECONDS):
            self._others = await self._run(_RENEW, self.server_id, self._state, _ALIVE_SECONDS)
        self._renewed = asyncio.get_running_loop().time()

    async def open(self, receive: Callable[[bytes], None]) -> None:
        """Join the other servers. Raises when Redis cannot be reached."""
        self.server_id = uuid.uuid4().hex
        self._state = "up"
        listening = asyncio.Event()
        for work in (self._listen(receive, listening), self._keep_alive()):
            task = asyncio.create_task(work)
            self._tasks.add(task)
        try:
            await self._redis.ping()
            async with asyncio.timeout(_ALIVE_SECONDS):
                await listening.wait()
            await self._renew()
        except BaseException:
            await self._stop_tasks()
            raise

    async def _keep_alive(self) -> None:
        failing = False
        while True:
            await asyncio.sleep(_RENEW_SECONDS)
            try:
                async with asyncio.timeout(_COMMAND_SECONDS):
                    await self.send(self.server_id, _ECHO)
                # Others need to reach us: a server that hears nothing lets its calls go.
                if asyncio.get_running_loop().time() - self._heard < _DEAF_SECONDS:
                    await self._renew()
                failing = False
            except (RedisError, OSError, TimeoutError) as exc:
                if not failing:
                    self._log("cluster.redis_unavailable", exc)
                failing = True

    async def _listen(self, receive: Callable[[bytes], None], listening: asyncio.Event) -> None:
        clock = asyncio.get_running_loop().time
        wait = 0.0  # the first time at once: until then other servers cannot reach us
        while True:
            try:
                async with self._redis.pubsub(ignore_subscribe_messages=False) as channel:
                    self._heard = clock()
                    await channel.subscribe(f"{self._prefix}to:{self.server_id}")
                    while clock() - self._heard < _DEAF_SECONDS:
                        message = await channel.get_message(timeout=1)
                        if message is None:
                            continue
                        self._heard = clock()
                        if message["type"] == "subscribe":
                            again = listening.is_set()
                            listening.set()
                            wait = 0.0
                            if again:
                                receive(_LISTENING_AGAIN)
                        elif message["type"] == "message" and message["data"] != _ECHO:
                            try:
                                receive(message["data"])
                            except Exception as exc:  # noqa: BLE001 - one bad message is no reason to go deaf
                                self._log("cluster.bad_message", exc)
                raise TimeoutError
            except Exception as exc:  # noqa: BLE001 - whatever it was, this server must listen again
                self._log("cluster.channel_lost", exc)
                await asyncio.sleep(wait)
                wait = _RECONNECT_SECONDS

    @staticmethod
    def _log(event: str, exc: BaseException, session_id: str | None = None) -> None:
        _log.error(
            event,
            extra={"event": event, "session_id": session_id, "error_class": type(exc).__name__},
        )

    async def leaving(self) -> None:
        """Stop being a server that calls can be handed to."""
        self._state = "leaving"
        await self._renew()

    async def _stop_tasks(self) -> None:
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()

    async def close(self) -> None:
        """Leave the other servers and close the connections this store opened."""
        await self._stop_tasks()
        try:
            await self._limited(self._redis.delete(f"{self._prefix}server:{self.server_id}"))
            await cast(Any, self._redis.srem(f"{self._prefix}servers", self.server_id))
        finally:
            if self._owns_client:
                await self._redis.aclose()
                await self._redis.connection_pool.disconnect()

    async def place(self, session_id: str, *, gone: str = "") -> Place:
        """Find the call's owner, and take it over when that server is gone."""
        where, server = await self._run(
            _PLACE, self.server_id, session_id, gone, self._ttl, _MISSED_MS
        )
        return Place(cast(Any, where.decode()), server.decode())

    async def own(self, session_id: str) -> bool:
        """True while this server owns the call."""
        owner = await self._limited(self._redis.get(f"{self._prefix}owner:{session_id}"))
        return bool(owner == self.server_id.encode())

    async def owned_elsewhere(self, session_id: str) -> bool:
        """True when another server owns the call."""
        owner = await self._limited(self._redis.get(f"{self._prefix}owner:{session_id}"))
        return owner is not None and owner != self.server_id.encode()

    async def token_hash(self, session_id: str) -> str | None:
        """Return the hash of the call's access token."""
        found = await self._limited(self._redis.get(f"{self._prefix}token:{session_id}"))
        if found is not None:
            return cast(bytes, found).decode()
        record = await self._limited(self._redis.get(f"{self._prefix}session:{session_id}"))
        return json.loads(record).get("client_token_hash") if record is not None else None

    async def take_calls(self) -> tuple[list[str], list[tuple[str, str]]]:
        """Return this server's active calls, after taking over those nobody looks after."""
        mine, taken = await self._run(_TAKE, self.server_id, self._ttl)
        names = [item.decode() for item in taken]
        return [sid.decode() for sid in mine], list(zip(names[::2], names[1::2], strict=True))

    async def owned(self) -> list[str]:
        """Return the active calls this server owns."""
        sids = [
            sid.decode()
            for sid in await self._limited(self._redis.smembers(f"{self._prefix}active"))
        ]
        if not sids:
            return []
        owners = await self._limited(
            self._redis.mget([f"{self._prefix}owner:{sid}" for sid in sids])
        )
        me = self.server_id.encode()
        return [sid for sid, owner in zip(sids, owners, strict=True) if owner == me]

    async def hand_over(self, session_ids: list[str]) -> list[str]:
        """Give up calls when another server is there to take them; return those that stay."""
        kept = await self._run(_HAND_OVER, self.server_id, _MISSED_MS, _WAKE, *session_ids)
        return [sid.decode() for sid in kept]

    def may_have_lost_calls(self) -> bool:
        """True when other servers were up and this one's name has run out since."""
        silent = asyncio.get_running_loop().time() - self._renewed
        return self._others > 0 and silent >= _ALIVE_SECONDS

    async def known(self, session_id: str) -> bool:
        """True while Redis has a record of the session."""
        return bool(await self._limited(self._redis.exists(f"{self._prefix}session:{session_id}")))

    async def salvage(self, session_id: str) -> Remains | None:
        """Return what is needed to stop a call whose record cannot be read."""
        raw = await self._limited(self._redis.get(f"{self._prefix}session:{session_id}"))
        try:
            data = json.loads(cast(bytes, raw))
            live = [item for item in data["attempts"] if item["stop_state"] in LIVE_STOP_STATES]
            running = [
                (item["provider"], item["provider_session_id"])
                for item in live
                if item["provider_session_id"]
            ]
            deadline, heartbeat = data["deadline_at"], data["last_heartbeat_at"]
            return Remains(
                datetime.fromisoformat(deadline) if deadline else None,
                datetime.fromisoformat(heartbeat) if heartbeat else None,
                tuple(running),
                len(running) < len(live),
            )
        except (ValueError, TypeError, KeyError):
            return None

    async def forget(self, session_id: str) -> None:
        """Take a session out of the active ones and the limits."""
        await self._run(_FORGET, self.server_id, session_id)

    async def send(self, server: str, message: bytes) -> bool:
        """Send a message to a server; ``False`` when it is not listening."""
        return bool(await self._limited(self._redis.publish(f"{self._prefix}to:{server}", message)))

    async def put(self, name: str, body: bytes) -> None:
        """Lay down a large body for another server."""
        await self._limited(self._redis.set(f"{self._prefix}body:{name}", body, ex=_BODY_SECONDS))

    async def fetch(self, name: str) -> bytes | None:
        """Return a body laid down by another server."""
        return cast(
            "bytes | None", await self._limited(self._redis.get(f"{self._prefix}body:{name}"))
        )

    async def drop(self, name: str) -> None:
        """Remove a body that is not needed any more."""
        await self._limited(self._redis.delete(f"{self._prefix}body:{name}"))

    async def first(self, name: str, seconds: int) -> bool:
        """True for the first server that asks for ``name`` within this time."""
        return bool(
            await self._limited(
                self._redis.set(f"{self._prefix}first:{name}", 1, nx=True, ex=seconds)
            )
        )
