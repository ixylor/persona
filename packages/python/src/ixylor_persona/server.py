"""FastAPI router and session orchestration."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import math
import os
import re
import secrets
import uuid
from collections import OrderedDict
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Coroutine,
    Iterable,
    Mapping,
    Sequence,
)
from contextlib import aclosing, asynccontextmanager, suppress
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Literal, TypeVar, cast

import httpx
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from starlette.types import Message

from ._builder import _persona_error
from ._errors import PersonaConfigError, SessionStartError, _DeadlineReachedError
from ._hooks import HOOK_TIMEOUT_SECONDS, _HookDispatcher
from ._languages import language_label
from ._logging import _install_json_handler
from ._preflight import ValidationReport, _brain_error, _Check, _Preflight
from ._relay import RELAYED, OwnerUnavailableError, Relay
from ._several import SessionIds, SeveralServersWarning
from ._shared import LIVE_STOP_STATES, NotOwnerError, SharedStore, held_units, never_opened
from .brain import Brain, BrainRuns, _dispatch_transcript, _request_session, handle_brain
from .brains import FallbackBrain, LLMAdapter, brains_from_env
from .brains.fallback import _EXHAUSTED_LINE
from .brains.registry import _BUILTINS, _validate_builtin_order
from .config import (
    _MAX_SESSION_SECONDS,
    BrainMode,
    Persona,
    ProviderName,
    _parse_provider_order,
    _read_personas,
    _resolve_order,
    _validate_provider_order,
    env_settings,
)
from .contracts import _Heartbeat, _Said, _SessionGet
from .models import (
    Attempt,
    BrainContext,
    InputMode,
    PendingCommit,
    PendingLine,
    RunningSession,
    Session,
    SessionEvent,
    SessionGrant,
    TranscriptTurn,
    _AttemptGrant,
    utcnow,
)
from .providers.anam import ANAM_TOKEN_SECONDS
from .providers.base import AmbiguousStartError, ProviderAdapter, _IncompleteListingError
from .providers.registry import _PROVIDERS, _AdapterSettings
from .providers.tavus import TavusAdapter, _PalStartCancelled, transcript_turns
from .store import InMemoryStore, SessionStore, _TavusPalStore
from .webhooks import verify_signature

if TYPE_CHECKING:
    from .providers.registry import _OwnedAdapter

_log = logging.getLogger(__name__)

_ANAM_SESSION_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_SID = re.compile(r"ps_[a-f0-9]{26}")
_MIN_PROVIDER_SECONDS = 15
"""Do not start a provider attempt with less session time than this left."""
_SWITCH_MARGIN_SECONDS = 15
"""Longest time a manual switch may need to end the old answer and provider first."""
_ANAM_TOKEN_SECONDS = ANAM_TOKEN_SECONDS
_SHUTDOWN_TIMEOUT_SECONDS = 10.0
"""Total time a graceful lifespan shutdown spends ending sessions and confirming stops."""
_PTT_COMMIT_SECONDS = 30
"""A push-to-talk commit admits one brain call within this many seconds of its receipt."""
_PTT_MAX_COMMITS = 8
"""Pending commits kept per session; the oldest is dropped beyond this."""
_START_EXPIRY_SECONDS = 120
"""A session still ``starting`` this long after creation has no live creator: end it."""
_DISCOVERY_INTERVAL_SECONDS = 30
"""Least time between provider listings run to find attempts whose provider id is unknown."""
_END_REASON_MAX_CHARS = 200
"""An application's end reason is cut to this length, never rejected: the call must end."""
_MAX_LINE_CHARS = 1000
"""Longest text the avatar can be made to say at once: about a minute, and one Tavus message."""
_MAX_LINES = 8
"""Lines from ``say`` that may wait for the browser at a time."""
_MAX_BROWSER_LINES = 50
"""Lines a browser may add to its call: the LLM reads every one of them in every turn."""
_QUICK_HEARTBEAT_SECONDS = 2
"""Heartbeat interval while the application may want the avatar to say something soon."""
_CLEANUP_DEADLINE_SECONDS = 20.0
"""Total time one cleanup pass spends stopping one session's attempts (all retries)."""
_TRANSLATION_SECONDS = 4.0
"""Longest a start waits for the lines the avatar speaks in the persona's language."""
_MAX_TRANSLATIONS = 256
_CLEANUP_CONCURRENCY = 8
"""Independent sessions the watchdog and sweeper clean up at the same time."""
_CALLBACK_SECRET_MAX_BYTES = 256
"""Tavus accepts callback secrets of 1..256 UTF-8 bytes."""
_INITIAL_SWEEP_SECONDS = 30
_LISTING_TIMEOUT_SECONDS = 20
_FAILOVER_STOP_SECONDS = 5.0
"""Longest time a failover waits for the old provider to stop; the sweeper keeps trying after."""
_MAX_CLAIMS = 4
"""Reported Anam calls of one session that are verified in the background at a time."""
_UNOPENED_GRACE_SECONDS = 60
"""Time after an unused provider token expired before its attempt may be given up."""
_HOOKS_DRAIN_SECONDS = 5.0
"""Longest time shutdown waits for application callbacks, so the last turns are delivered."""
_ANAM_LOOKUP_INTERVAL = timedelta(seconds=2)
_MAX_WEBHOOK_BYTES = 256 * 1024
_WEBHOOK_HANDLE_SECONDS = 2
_BODY_LIMITS = {
    "/sessions": 64 * 1024,
    "/sessions/{sid}/turn": 16 * 1024,
    "/sessions/{sid}/transcript": 3 * 1024 * 1024,
    "/sessions/{sid}/end": 16 * 1024,
    "/sessions/{sid}/heartbeat": 16 * 1024,
    "/sessions/{sid}/say": 16 * 1024,
    "/sessions/{sid}/failover": 64 * 1024,
    "/sessions/{sid}/provider-session": 16 * 1024,
    "/local/say": 32 * 1024,
}
_MAX_BRAIN_BYTES = 4 * 1024 * 1024
_FAILOVER_LOG_REASONS = {
    "manual",
    "stall",
    "start_timeout",
    "media_stall",
    "provider_error",
    "disconnect",
    "adapter_error",
    "start_failed",
    "transport_lost",
    "network",
    "provider_down",
    "daily_error",
    "replica_left",
    "auth_failed",
    "quota",
}

_STORE_SECONDS = 2.0
"""Longest wait for a shared store where a call must be stopped whatever it answers."""
_RECORD_LOST_SECONDS = 8
"""Time a running call's record has to be missing before the call is stopped."""
_LONG_AGO = datetime.min.replace(tzinfo=UTC)
_T = TypeVar("_T")


def _validate_server_secrets(
    brain: str, callback: str, tavus_configured: bool, *, sdk: bool = True
) -> None:
    if sdk and not brain.strip():
        raise ValueError("brain_secret must be a non-empty secret")
    if tavus_configured and not callback.strip():
        raise ValueError("tavus_callback_secret is required when Tavus is configured")
    if len(callback.encode("utf-8")) > _CALLBACK_SECRET_MAX_BYTES:
        raise ValueError("tavus_callback_secret must be 1..256 UTF-8 bytes")


def _hash_token(token: str) -> str:
    """Return the stored form of a client capability token (SHA-256 hex)."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _bearer(request: Request) -> str:
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    return value.strip() if scheme.lower() == "bearer" else ""


class _BudgetExceededError(Exception):
    """Another provider attempt would exceed ``max_concurrent_sessions`` outstanding attempts."""


@dataclass(frozen=True)
class _AnamLookup:
    provider_id: str
    expires_at: datetime
    key: str | None = None
    failed: bool = True


class _SessionLocks:
    """Per-session asyncio locks that exist only while someone holds or waits for them."""

    def __init__(self) -> None:
        self._entries: dict[str, tuple[asyncio.Lock, int]] = {}

    def __len__(self) -> int:
        return len(self._entries)

    def held(self, sid: str) -> bool:
        """True while someone holds or waits for the session's lock."""
        return sid in self._entries

    @asynccontextmanager
    async def hold(self, sid: str) -> AsyncIterator[None]:
        lock, users = self._entries.get(sid, (asyncio.Lock(), 0))
        self._entries[sid] = (lock, users + 1)
        try:
            async with lock:
                yield
        finally:
            lock, users = self._entries[sid]
            if users <= 1:
                del self._entries[sid]
            else:
                self._entries[sid] = (lock, users - 1)


def _validation_field(exc: RequestValidationError) -> str:
    errors = exc.errors()
    location = errors[0].get("loc", ()) if errors and isinstance(errors[0], dict) else ()
    # Locations can contain request-supplied mapping keys: keep a short, plain prefix only.
    parts = [
        str(part)[:32]
        for part in location
        if isinstance(part, int) or (isinstance(part, str) and re.fullmatch(r"\w{1,32}", part))
    ]
    return ".".join(parts)[:128]


class _PassedOn(Exception):
    """The server that owns the call has answered the request."""

    def __init__(self, response: Response) -> None:
        self.response = response


class _BoundedRoute(APIRoute):
    """SDK route whose request-validation errors never echo the request."""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()
        limit = (
            _MAX_BRAIN_BYTES
            if self.path.endswith("/chat/completions")
            else next(
                (size for path, size in _BODY_LIMITS.items() if self.path.endswith(path)), None
            )
        )

        async def bounded(request: Request) -> Response:
            if limit is not None:
                receive = request.receive
                received = 0

                async def limited_receive() -> Message:
                    nonlocal received
                    message = await receive()
                    if message["type"] == "http.request":
                        received += len(message.get("body", b""))
                        if received > limit:
                            raise HTTPException(413, detail={"error": "request_too_large"})
                    return message

                request = Request(request.scope, receive=limited_receive)
            try:
                return await handler(request)
            except _PassedOn as passed:
                return passed.response
            except NotOwnerError:
                raise _call_moved() from None
            except RequestValidationError as exc:
                detail = {"error": "invalid_request", "message": "The request is invalid."}
                if field := _validation_field(exc):
                    detail["field"] = field
                return JSONResponse({"detail": detail}, status_code=422)

        return bounded


def _call_moved() -> HTTPException:
    """The answer when the call is changing servers: browsers ask again after this code."""
    return HTTPException(503, detail={"error": "server_error"})


def _session_input(field: str, message: str) -> SessionStartError:
    return SessionStartError("invalid_session_input", message, field=field)


def _metadata(value: object) -> dict[str, object]:
    if value is None:
        return {}
    if not isinstance(value, Mapping) or any(not isinstance(key, str) for key in value):
        raise _session_input("metadata", "Metadata must be a JSON object.")
    try:
        encoded = json.dumps(
            dict(value), ensure_ascii=False, separators=(",", ":"), allow_nan=False
        ).encode()
    except (TypeError, ValueError, RecursionError):
        raise _session_input("metadata", "Metadata must contain valid JSON values.") from None
    if len(encoded) > 8192:
        raise _session_input("metadata", "Metadata must fit in 8192 bytes of UTF-8 JSON.")
    data: dict[str, object] = json.loads(encoded)
    data.pop("auth", None)
    return data


class _Create(BaseModel):
    persona: str | None = None
    metadata: dict[str, object] = Field(default_factory=dict)
    input_mode: InputMode | None = None

    @model_validator(mode="before")
    @classmethod
    def _safe_input(cls, value: object) -> object:
        if not isinstance(value, dict):
            raise HTTPException(
                422, detail=_session_input("body", "Expected a JSON object.").to_dict()
            )
        if value.keys() - {"persona", "metadata", "input_mode"}:
            raise HTTPException(
                422, detail=_session_input("body", "Unknown session field.").to_dict()
            )
        try:
            data = dict(value)
            data["metadata"] = _metadata(value.get("metadata"))
            _validate_mode(value.get("input_mode"))
            if (name := value.get("persona")) is not None and (
                not isinstance(name, str) or re.fullmatch(r"[a-z0-9-]+", name) is None
            ):
                raise _session_input("persona", "Expected a registered persona name.")
        except SessionStartError as exc:
            raise HTTPException(exc.http_status, detail=exc.to_dict()) from None
        return data


def _line(text: str) -> str:
    """Return the text as the avatar will say it, or raise ``ValueError``."""
    line = " ".join(text.split())
    if not line:
        raise ValueError("say needs some text")
    if len(line.encode("utf-16-le", "surrogatepass")) // 2 > _MAX_LINE_CHARS:  # as browsers count
        raise ValueError(f"say takes at most {_MAX_LINE_CHARS} characters")
    return line


def _validate_mode(mode: object) -> None:
    if mode is not None and mode not in ("hands_free", "push_to_talk"):
        raise _session_input("input_mode", "Unknown input mode.")


class _Failover(BaseModel):
    # Plain names at this boundary: matched against the session's configured order, so a
    # provider unknown to this session is a 409, whatever adapters exist.
    from_provider: str = Field(min_length=1, max_length=64)
    reason: str
    target: str | None = Field(default=None, min_length=1, max_length=64)
    expected_attempt: int | None = Field(default=None, strict=True)


class _ProviderSession(BaseModel):
    provider: ProviderName
    provider_session_id: str = Field(min_length=1, max_length=128)


class _Turn(BaseModel):
    role: Literal["user", "assistant"]
    text: str = Field(max_length=4000)
    provider: ProviderName
    interrupted: bool = False


class _Turns(BaseModel):
    turns: list[_Turn] = Field(max_length=50)


class _ModeAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["mode"]
    mode: InputMode


class _CommitAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["commit"]
    turn_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    text_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


class _CancelAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["cancel"]
    turn_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")


async def _together(work: Iterable[Awaitable[object]]) -> None:
    """Run everything to its end, then raise the first failure: nothing goes on unattended."""
    for result in await asyncio.gather(*work, return_exceptions=True):
        if isinstance(result, BaseException):
            raise result


class _HoldAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["hold"]
    turn_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    seq: int | None = Field(default=None, ge=0)


_TurnAction = Annotated[
    _ModeAction | _CommitAction | _CancelAction | _HoldAction, Field(discriminator="action")
]


AuthHook = Callable[[Request], Awaitable[Mapping[str, object] | None]]
TranscriptHook = Callable[[str, TranscriptTurn], Awaitable[None]]
SessionHook = Callable[[str | None, SessionEvent], Awaitable[None]]


class PersonaServer:
    """Mountable FastAPI SDK with provider failover and custom brain."""

    def __init__(
        self,
        *,
        personas: str | Path | Sequence[Persona | Mapping[str, object]] = (),
        persona_loader: Callable[[str], Awaitable[Persona | Mapping[str, object] | None]]
        | None = None,
        brain: Brain | None = None,
        brains: Mapping[str, LLMAdapter | Brain] | None = None,
        brain_order: Sequence[str] | None = None,
        brain_options: Mapping[str, object] | None = None,
        brain_first_token_timeout_seconds: float | None = None,
        brain_idle_timeout_seconds: float | None = None,
        brain_mode: BrainMode = "sdk",
        public_base_url: str | None = None,
        anam_api_key: str | None = None,
        tavus_api_key: str | None = None,
        provider_order: Sequence[str] | None = None,
        brain_secret: str | None = None,
        tavus_callback_secret: str = "",
        anam_llm_id: str | None = None,
        tavus_pal_id: str | None = None,
        anam_api_key_id: str | None = None,
        store: SessionStore | None = None,
        on_transcript: TranscriptHook | None = None,
        on_session_event: SessionHook | None = None,
        authorize: AuthHook | None = None,
        prefix: str = "/persona",
        http_client: httpx.AsyncClient | None = None,
        adapters: dict[ProviderName, ProviderAdapter] | None = None,
        brain_keepalive_seconds: float = 10,
        heartbeat_timeout_seconds: float = 30,
        reconnect_seconds: float = 60,
        max_concurrent_sessions: int = 3,
        max_switches_per_session: int = 3,
        max_sessions_per_user: int | None = None,
        dev_mode: bool = False,
        log_json: bool = False,
        clock: Callable[[], datetime] = utcnow,
        preflight_timeout_seconds: float = 8,
    ) -> None:
        """Configure personas, provider adapters and routes.

        ``provider_order`` sets the default for personas without an explicit order. It must
        contain 1..3 unique built-in providers configured by key or injected adapter.
        ``None`` uses built-in registry order filtered to the configured providers.

        ``max_switches_per_session`` limits manual switches. ``max_sessions_per_user``
        optionally limits concurrent sessions for each string ``user_id`` from ``authorize``.
        ``tavus_pal_id`` supplies a deployment default for personas without an explicit PAL.
        ``brain_mode`` supplies the default for personas without an explicit mode.
        """
        tavus_callback_secret = tavus_callback_secret or ""  # from_env passes None when unset
        public_base_url = public_base_url or ""
        brain_secret = brain_secret or ""
        if brain_mode not in ("sdk", "provider"):
            raise ValueError('brain_mode must be "sdk" or "provider"')
        self._default_brain_mode = brain_mode
        keys = {"anam_api_key": anam_api_key, "tavus_api_key": tavus_api_key}
        provider_keys = {name: keys[spec.key_setting] for name, spec in _PROVIDERS.items()}
        self._available_providers: set[str] = (
            set(adapters)
            if adapters is not None
            else {name for name, key in provider_keys.items() if key}
        )
        self._default_order = _validate_provider_order(provider_order, self._available_providers)
        self._real_providers = adapters is None
        self.store = store or InMemoryStore(clock=clock)
        self._adapter_settings = _AdapterSettings(
            public_base_url=public_base_url,
            prefix=prefix,
            brain_secret=brain_secret,
            tavus_callback_secret=tavus_callback_secret,
            anam_llm_id=anam_llm_id,
            tavus_pal_id=tavus_pal_id,
            pal_store=(
                self.store if isinstance(self.store, _TavusPalStore) else InMemoryStore(clock=clock)
            ),
            clock=clock,
            anam_api_key_id=anam_api_key_id,
            http_client=http_client,
            dev_mode=dev_mode,
        )
        self._brain: Brain | None
        self._brain_names = frozenset(brains or {})
        if brains is not None:
            if brain is not None:
                raise ValueError("brain and brains are mutually exclusive")
            if brain_order is None:
                brain_order = [n for n in _BUILTINS if n in brains] + [
                    n for n in brains if n not in _BUILTINS
                ]
            self._brain = FallbackBrain(brains, brain_order, **(brain_options or {}))  # type: ignore[arg-type]
        elif brain is None and brain_mode == "sdk":
            raise ValueError("One of brain or brains is required")
        else:
            self._brain = brain
        for setting, value in (
            ("brain_first_token_timeout_seconds", brain_first_token_timeout_seconds),
            ("brain_idle_timeout_seconds", brain_idle_timeout_seconds),
        ):
            if value is not None and (not math.isfinite(value) or value <= 0):
                raise ValueError(f"{setting} must be positive")
        self._brain_first = brain_first_token_timeout_seconds
        self._brain_idle = brain_idle_timeout_seconds
        self._persona_loader = persona_loader
        if brain_mode == "sdk" and not public_base_url.strip():
            raise ValueError("public_base_url is required for SDK brain mode")
        _validate_server_secrets(
            brain_secret,
            tavus_callback_secret,
            brain_mode == "sdk" and bool(tavus_api_key and adapters is None),
            sdk=brain_mode == "sdk",
        )
        loaded_personas = _read_personas(personas, self._prepare_persona)
        self.personas = {p.name: p for p in loaded_personas}
        if not math.isfinite(preflight_timeout_seconds) or preflight_timeout_seconds <= 0:
            raise ValueError("preflight_timeout_seconds must be positive and finite")
        self._preflight = _Preflight(
            clock, preflight_timeout_seconds, public_base_url.rstrip(":/") + prefix
        )
        self._env_brain = False
        if brain_keepalive_seconds <= 0:
            raise ValueError("brain_keepalive_seconds must be positive")
        if heartbeat_timeout_seconds <= 0:
            raise ValueError("heartbeat_timeout_seconds must be positive")
        if not math.isfinite(reconnect_seconds) or reconnect_seconds < 0:
            raise ValueError("reconnect_seconds must be nonnegative and finite")
        if max_concurrent_sessions < 1:
            raise ValueError("max_concurrent_sessions must be at least 1")
        if max_switches_per_session < 1:
            raise ValueError("max_switches_per_session must be at least 1")
        if max_sessions_per_user is not None and max_sessions_per_user < 1:
            raise ValueError("max_sessions_per_user must be at least 1")
        self._secret = brain_secret.encode("utf-8")
        self._brain_clients = (self._brain,) if brains is None else tuple(brains.values())
        self._callback_secret = tavus_callback_secret
        self._on_transcript = on_transcript
        self._on_event = on_session_event
        self._authorize = authorize
        self._clock = clock
        self._heartbeat_timeout_seconds = heartbeat_timeout_seconds
        self._reconnect_seconds = reconnect_seconds
        self._max_concurrent_sessions = max_concurrent_sessions
        self._max_switches_per_session = max_switches_per_session
        self._max_sessions_per_user = max_sessions_per_user
        self._warned_missing_user_id = False
        # Serializes counting and reserving provider attempts and per-user sessions. A shared
        # store counts across servers instead, in one step with the write.
        # Always taken after a session lock, never before (lock order: session, then budget).
        self._budget_lock = asyncio.Lock()
        self._last_discovery: datetime | None = None
        self._listed_at: dict[str, datetime] = {}
        """Start of the newest provider listing that was complete and fully reconciled."""
        if authorize is None and adapters is None and self._available_providers:
            _log.warning(
                "No authorize hook: anyone who can reach POST /sessions can start paid "
                "provider sessions. Pass authorize= to require application auth.",
                extra={
                    "event": "security.authorize_missing",
                    "session_id": None,
                    "provider": None,
                    "attempt": None,
                },
            )
        self._stop_retry_delays: tuple[float, ...] = (0.5, 1.0, 2.0)
        self._cleanup_deadline_seconds = _CLEANUP_DEADLINE_SECONDS
        self._cleanup_concurrency = _CLEANUP_CONCURRENCY
        self._hooks = _HookDispatcher()
        self._shutdown_timeout_seconds = _SHUTDOWN_TIMEOUT_SECONDS
        self._loop_tasks: set[asyncio.Task[None]] = set()
        self._logged_not_started = False
        self._json_handler = _install_json_handler() if log_json else None
        if dev_mode:
            _log.warning(
                "Dev mode enabled: Tavus conversations use test_mode and will not connect",
                extra={
                    "event": "dev_mode.enabled",
                    "session_id": None,
                    "provider": "tavus",
                    "attempt": None,
                },
            )
        self._brain_keepalive_seconds = brain_keepalive_seconds
        self._owned_adapters: list[_OwnedAdapter] = []
        if adapters is None:
            self._adapters: dict[ProviderName, ProviderAdapter] = {}
            for name, key in provider_keys.items():
                if key and (
                    adapter := _PROVIDERS[name].create_adapter(key, self._adapter_settings)
                ):
                    self._adapters[name] = adapter
                    self._owned_adapters.append(adapter)
        else:
            self._adapters = adapters
        self._locks = _SessionLocks()
        self._shared = self.store if isinstance(self.store, SharedStore) else None
        self._relay: Relay | None = None
        """Set while the lifespan runs with a shared store."""
        self._ids = SessionIds(brain_secret or anam_api_key or tavus_api_key or "", clock)
        self._several = SeveralServersWarning(self._ids, clock)
        self._running_calls: dict[str, set[tuple[ProviderName, str]]] = {}
        """Provider calls of this server's sessions, kept with a shared store only."""
        self._missing_records: dict[str, datetime] = {}
        """Sessions with a running provider call whose record is gone, and since when."""
        self._store_failed = False
        self._store_back: datetime | None = None
        """When the store answered again after it had failed."""
        self._log_key = secrets.token_bytes(32)
        self._runs = BrainRuns()
        self._translations: OrderedDict[tuple[str, str], str] = OrderedDict()
        """Spoken lines by language and original text, so each is translated once."""
        self._seen_webhooks: OrderedDict[str, None] = OrderedDict()
        self._webhooks_in_progress: set[str] = set()
        self._webhook_progress: OrderedDict[str, int] = OrderedDict()
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._anam_lookups: OrderedDict[str, _AnamLookup] = OrderedDict()
        self._claims: dict[tuple[str, str], asyncio.Task[None]] = {}
        """Reported Anam calls, by session, that are still being verified in the background."""
        self._proven_listings: set[ProviderName] = set()
        """Providers whose filtered listing has shown a call of this server."""
        self._unreported_ends: set[str] = set()
        """Ended sessions whose end could not be stored, so the application was not told yet."""
        self._old_browsers: set[str] = set()
        """Sessions whose browser is older than 0.4.5: it neither reports silence nor says lines."""
        self._claim_delays: tuple[float, ...] = (2.0, 2.0, 3.0, 5.0, 8.0, 15.0)
        if self._shared is not None:
            self._shared.unopened = self._unopened
        # A dependency, so that it runs after those the application gives to include_router.
        shared = [Depends(self._pass_on_call)] if self._shared is not None else None
        self.router = APIRouter(route_class=_BoundedRoute, dependencies=shared)

        self._routes()

    @classmethod
    def from_env(
        cls,
        *,
        personas: str | Path | Sequence[Persona | Mapping[str, object]] = (),
        brain: Brain | None = None,
        brains: Mapping[str, LLMAdapter | Brain] | None = None,
        **kwargs: object,
    ) -> PersonaServer:
        """Create a server from environment variables, overridden by explicit keyword arguments.

        ``PERSONA_PROVIDER_ORDER`` and ``PERSONA_BRAIN_ORDER`` accept comma-separated names.
        Without an explicit brain, the latter loads configured built-in model adapters.
        Whitespace around each name is ignored, and empty entries are rejected.
        """
        env = env_settings()
        settings: dict[str, object] = {**env, **kwargs}
        if settings.get("brain_mode") is None:
            settings["brain_mode"] = "sdk"
        if settings["brain_mode"] == "sdk" and (
            not settings.get("public_base_url") or not settings.get("brain_secret")
        ):
            raise ValueError("PERSONA_PUBLIC_BASE_URL and PERSONA_BRAIN_SECRET are required")
        if "provider_order" not in kwargs and (order := env["provider_order"]) is not None:
            settings["provider_order"] = _parse_provider_order(order)
        for setting in (
            "brain_first_token_timeout_seconds",
            "brain_idle_timeout_seconds",
            "reconnect_seconds",
        ):
            key = "PERSONA_" + setting.upper()
            if setting not in kwargs and key in os.environ:
                settings[setting] = float(os.environ[key])
        env_brain = False
        raw = os.getenv("PERSONA_BRAIN_ORDER")
        # A provider-default deployment loads model adapters only when a brain order is
        # configured (mixed modes); a provider-only deployment stays dependency-free.
        if brain is None and (
            settings["brain_mode"] == "sdk"
            or brains is not None
            or "brain_order" in kwargs
            or raw is not None
        ):
            if raw is not None and "brain_order" not in kwargs:
                names = [n.strip() for n in raw.split(",")]
                if not all(names):
                    raise ValueError("brain_order: empty entry in PERSONA_BRAIN_ORDER")
                settings["brain_order"] = names
            if brains is None and (raw is not None or settings.get("brain_order") is not None):
                requested = settings.get("brain_order")
                if isinstance(requested, Sequence) and not isinstance(requested, str):
                    _validate_builtin_order(requested, os.environ)
                brains = brains_from_env()
                env_brain = True
            if "PERSONA_BRAIN_EXHAUSTED_LINE" in os.environ:
                options = kwargs.get("brain_options")
                if isinstance(options, Mapping) or "brain_options" not in kwargs:
                    settings["brain_options"] = {
                        "exhausted_line": os.environ["PERSONA_BRAIN_EXHAUSTED_LINE"],
                        **(options if isinstance(options, Mapping) else {}),
                    }
        server = cls(personas=personas, brain=brain, brains=brains, **settings)  # type: ignore[arg-type]
        server._env_brain = env_brain
        return server

    def _prepare_persona(self, persona: Persona) -> Persona:
        resolved = self._resolve_persona(persona)
        try:
            self._check_persona_readiness(resolved)
        except SessionStartError as exc:
            raise ValueError(f"persona {resolved.name}: {exc}") from exc
        return resolved.model_copy(deep=True)

    def _resolve_persona(self, persona: Persona) -> Persona:
        if persona.brain_mode is None:
            persona = persona.model_copy(update={"brain_mode": self._default_brain_mode})
        return _resolve_order(persona, self._default_order, self._available_providers)

    def _check_persona_readiness(self, resolved: Persona) -> None:
        order = resolved.failover.order or ()
        if resolved._uses_sdk_brain():
            for name in resolved.brain.order or ():
                if name not in self._brain_names:
                    raise _brain_error(name)
            if self._brain is None:
                raise _brain_error(None)
            if not self._adapter_settings.public_base_url.strip():
                raise PersonaConfigError("public_base_url", "SDK brain mode requires a public URL.")
            try:
                _validate_server_secrets(
                    self._adapter_settings.brain_secret,
                    self._adapter_settings.tavus_callback_secret,
                    self._real_providers
                    and "tavus" in order
                    and resolved._brain_mode("tavus") == "sdk",
                )
            except ValueError as exc:
                raise PersonaConfigError(str(exc).split()[0], str(exc)) from None
            if not resolved.prompt and self._needs_prompt(resolved):
                raise PersonaConfigError("prompt", "SDK brain mode requires a prompt.")
        if self._real_providers:
            for provider in order:
                try:
                    _PROVIDERS[provider].check_readiness(resolved, self._adapter_settings)
                except ValueError as exc:
                    field = str(exc).split()[0]
                    if field == "anam_llm_id":
                        field = "ANAM_LLM_ID"
                    raise PersonaConfigError(field, str(exc), provider) from None

    def _needs_prompt(self, persona: Persona) -> bool:
        # Built-in model adapters use the persona prompt as their system prompt. A custom brain
        # may supply its own instructions, so an empty prompt stays valid for it.
        if not isinstance(self._brain, FallbackBrain):
            return False
        names = persona.brain.order or self._brain._order
        return any(isinstance(self._brain._llms.get(name), LLMAdapter) for name in names)

    def set_persona(self, persona: Persona | Mapping[str, object]) -> Persona:
        """Validate and register a persona for new sessions, replacing any with the same name."""
        validated = self._prepare_persona(
            Persona.model_validate(persona.model_dump(warnings=False))
            if isinstance(persona, Persona)
            else Persona.model_validate(persona)
        )
        self.personas[validated.name] = validated
        return validated.model_copy(deep=True)

    def remove_persona(self, name: str) -> bool:
        """Remove a registered persona and return whether it existed."""
        return self.personas.pop(name, None) is not None

    async def _load_persona(self, name: str) -> Persona | None:
        if self._persona_loader is None:
            return None
        loaded = await asyncio.wait_for(self._persona_loader(name), HOOK_TIMEOUT_SECONDS)
        # Another request or explicit registration may have filled the cache while we waited.
        if registered := self.personas.get(name):
            return self._session_config(registered, "ids")
        if loaded is None:
            return None
        persona = Persona.model_validate(loaded)
        if persona.name != name:
            raise ValueError("persona loader returned a different name")
        prepared = self._session_config(persona, "ids")
        self.personas[name] = prepared.model_copy(deep=True)
        return prepared

    def _session_config(self, persona: Persona, check: _Check) -> Persona:
        if check not in ("none", "ids", "strict"):
            raise _session_input("check", 'Check must be "none", "ids", or "strict".')
        if not isinstance(persona, Persona):
            raise PersonaConfigError("persona", "Expected a validated Persona.")
        try:
            snapshot = Persona.model_validate(
                persona.model_dump(warnings=False),
                context={"injected_providers": self._available_providers - _PROVIDERS.keys()},
            )
        except ValidationError as exc:
            raise _persona_error(exc) from None
        try:
            resolved = self._resolve_persona(snapshot)
        except ValueError as exc:
            raise PersonaConfigError(str(exc).split()[0].rstrip(":"), str(exc)) from None
        self._check_persona_readiness(resolved)
        return resolved

    async def validate_persona(self, persona: Persona, check: _Check = "ids") -> ValidationReport:
        """Validate a persona and its providers without starting a billable session.

        Use "ids" for resource lookups, "strict" for additional Tavus and brain probes,
        or "none" to skip remote checks for a trusted persona. Failures raise SessionStartError.
        """
        prepared = self._session_config(persona, check)
        report, _ = await self._preflight.run(
            prepared, check, self._adapters, self._brain, self._env_brain
        )
        return report

    def _require_lifespan(self) -> None:
        if self._loop_tasks and all(not task.done() for task in self._loop_tasks):
            return
        message = (
            "Pass lifespan=server.lifespan to FastAPI or enter "
            "server.lifespan(app) from your app's lifespan."
        )
        if not self._logged_not_started:
            self._logged_not_started = True
            _log.error(message, extra={"event": "server.not_started"})
        raise SessionStartError("server_not_started", message, http_status=503)

    async def create_session(
        self,
        persona: Persona,
        *,
        metadata: Mapping[str, object] | None = None,
        user_id: str | None = None,
        input_mode: InputMode | None = None,
        check: _Check = "ids",
    ) -> SessionGrant:
        """Admit, validate and start a session from a customer-owned endpoint.

        Pass trusted ``user_id`` from application auth for per-user limits. Metadata is a
        JSON object up to 8192 UTF-8 bytes. Input mode defaults to the persona's setting.
        Use ``check="strict"`` for extra provider probes or ``"none"`` for trusted personas.
        Return ``grant.model_dump(mode="json")`` to the browser. Failures raise SessionStartError.
        The SDK lifespan must be running.
        """
        _validate_mode(input_mode)
        if user_id is not None and (
            not isinstance(user_id, str) or not user_id.strip() or len(user_id) > 256
        ):
            raise _session_input("user_id", "Expected a nonblank user ID up to 256 characters.")
        auth: dict[str, object] | None = {"user_id": user_id} if user_id is not None else None
        return await self._create_session(
            self._session_config(persona, check), _metadata(metadata), auth, input_mode, check
        )

    async def list_sessions(self) -> list[RunningSession]:
        """Return the sessions in this server's store that may still cost money.

        Includes sessions that are starting, and ended ones whose provider stop is unconfirmed.
        The server does not check who asks: call this only from code your application protects.
        """
        return [
            RunningSession(
                session_id=session.id,
                user_id=user_id if isinstance(user_id, str) else None,
                persona=session.persona.name,
                provider=session.provider,
                status=session.status,
                started_at=session.created_at,
                deadline_at=session.deadline_at,
                stop_pending=session.needs_cleanup,
            )
            for session in await self.store.list_active()
            for user_id in [(session.auth or {}).get("user_id")]
        ]

    async def end_session(
        self, session_id: str, *, reason: str = "ended"
    ) -> Literal["confirmed", "pending"] | None:
        """End one session exactly as the browser's end does, and stop its provider.

        Returns ``"confirmed"`` once every provider attempt is stopped, ``"pending"`` while the
        server keeps retrying, or ``None`` when this server's store has no such session. Safe to
        repeat and to call at the same time as any other end. The end completes even if the
        caller is cancelled. ``reason`` (cut to 200 characters) is recorded by the call that ends
        the session, in the ``session.ended`` log and in the session state its browser can read.
        The server does not check who asks: call this only from code your application protects.
        """
        if not _SID.fullmatch(session_id):
            return None
        # A task of its own: a caller that times out, or a brain ending its own session (which
        # cancels the brain), must not interrupt a stop that is already under way.
        task = asyncio.create_task(self._end_anywhere(session_id, reason[:_END_REASON_MAX_CHARS]))
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)
        return await asyncio.shield(task)

    async def say(self, session_id: str, text: str) -> bool:
        """Have the avatar of a running call say exactly these words; the LLM is not asked.

        Returns True once the words wait for the call's browser, which has the avatar say them
        when nobody else is speaking. ``on_transcript`` reports them when it did. Returns False
        when the call is over, when 8 lines are waiting already, or when the browser runs an SDK
        before 0.4.5. Raises ``ValueError`` for an empty text or one above 1,000 characters.
        The server does not check who asks: call this only from code your application protects.
        """
        line = _line(text)
        if not _SID.fullmatch(session_id):
            return False
        if self._relay is not None:
            answer = await self._relay.method(session_id, "say", text=line)
            if answer is not None:
                return bool(answer[0])
        return await self._say(session_id, line)

    async def _say(self, session_id: str, line: str) -> bool:
        async with self._locks.hold(session_id):
            session = await self.store.get(session_id)
            if session is None or session.status == "ended" or session_id in self._unreported_ends:
                return False
            if session_id in self._old_browsers or len(session.lines) >= _MAX_LINES:
                self._log("say.refused", session, level=logging.WARNING)
                return False
            idle = session.idle_at is not None
            session.lines.append(PendingLine(uuid.uuid4().hex, line, while_idle=idle))
            await self.store.update(session)
            return True

    async def _end_anywhere(self, sid: str, reason: str) -> Literal["confirmed", "pending"] | None:
        """End a call on the server that owns it."""
        if self._relay is not None:
            answer = await self._relay.method(sid, "end", reason=reason)
            if answer is not None:
                return cast(Literal["confirmed", "pending"] | None, answer[0])
        return await self._end_by_id(sid, reason)

    async def _run_for_other(self, method: str, header: dict[str, Any]) -> object:
        """Run a server method that another server passed on, because this one owns the call."""
        sid, values = header["sid"], header["values"]
        if method == "say":
            return await self._say(sid, values["text"])
        return await self._end_by_id(sid, values["reason"])

    async def _pass_on_call(self, request: Request, response: Response) -> None:
        """Have the call's owner answer a browser's request, if that is another server."""
        sid = request.path_params.get("sid")
        if (
            self._relay is None
            or sid is None
            or request.method == "GET"
            or request.scope.get(RELAYED)
            or not _SID.fullmatch(sid)
        ):
            return
        action = request.scope["path"].rsplit("/", 1)[1]
        # Strangers get no further than this server: it refuses them itself.
        token = _bearer(request) or (await self._body_token(request) if action == "end" else "")
        try:
            expected = await self._relay.store.token_hash(sid) if token else None
        except Exception as exc:  # noqa: BLE001 - the store's own errors, whatever it is made of
            raise self._store_down(exc, sid) from None
        if expected is None or not hmac.compare_digest(_hash_token(token), expected):
            return
        answer = await self._pass_on(request, sid, f"/sessions/{sid}/{action}")
        if answer is not None:
            # What the application's own dependencies set, as on the owner.
            answer.raw_headers.extend(response.raw_headers)
            raise _PassedOn(answer)

    def _store_down(self, exc: BaseException, sid: str) -> HTTPException:
        self._log_failure("cluster.store_failed", exc, session_id=sid)
        return HTTPException(503, detail={"error": "server_error"})

    async def _pass_on(self, request: Request, sid: str, path: str) -> Response | None:
        """Return the owner's answer to a request for one call; ``None`` when this server is it."""
        if self._relay is None or request.scope.get(RELAYED):
            return None
        names = ["content-type", "x-tavus-signature"]
        if not path.startswith("/brain/"):
            names.append("authorization")
        headers = {name: value for name in names if (value := request.headers.get(name))}
        body = await request.body()
        try:
            answer = await self._relay.request(sid, path, headers, body)
        except OwnerUnavailableError:
            raise _call_moved() from None
        except Exception as exc:  # noqa: BLE001 - the store's own errors, whatever it is made of
            raise self._store_down(exc, sid) from None
        if answer is not None and answer.status_code >= 400 and isinstance(answer.body, bytes):
            # Raised, as the owner did, so that the application's own error handlers see it.
            try:
                content = json.loads(answer.body)
            except ValueError:
                return answer
            if isinstance(content, dict) and content.keys() == {"detail"}:
                raise HTTPException(answer.status_code, detail=content["detail"])
        return answer

    async def _handles(self, sid: str) -> bool:
        """True when this server looks after the call."""
        return self._relay is None or await self._relay.here(sid)

    def _took_over(self, sid: str) -> None:
        _log.warning(
            "cluster.call_taken_over",
            extra={
                "event": "cluster.call_taken_over",
                "session_id": sid,
                "provider": None,
                "attempt": None,
            },
        )

    def _look_after_calls(self, again: bool) -> None:
        """Take calls another server left, or check what happened while nobody could reach us."""

        async def look() -> None:
            try:
                if again:
                    await self._check_replies()
                else:
                    await self._take_calls()
            except Exception as exc:  # noqa: BLE001 - the next sweep does the same
                self._log_failure("cluster.look_failed", exc)

        task = asyncio.create_task(look())
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)

    async def _take_calls(self) -> list[str]:
        """Return the ids of this server's active calls, with those nobody looked after."""
        if self._shared is None or self._relay is None:
            return []
        sids, taken = await self._shared.take_calls()
        for sid, before in taken:
            await self._relay.announce(sid, before)
        return sids

    async def _check_replies(self) -> None:
        """Cut off replies for calls that another server took without our hearing of it."""
        if self._shared is not None:
            for sid in self._runs.sessions():
                if await self._shared.owned_elsewhere(sid):
                    self._lost_call(sid)

    def _lost_call(self, sid: str) -> None:
        """Another server took the call: whatever this one still does for it is void."""
        task = asyncio.create_task(self._runs.cancel_session(sid))
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)

    def _unopened(self, session: Session) -> bool:
        return never_opened(session) and not any(sid == session.id for sid, _ in self._claims)

    async def _end_by_id(
        self, sid: str, reason: str = ""
    ) -> Literal["confirmed", "pending"] | None:
        async with self._locks.hold(sid):
            session = await self.store.get(sid)
            if session is None:
                return None
            # At the time limit the browser ends the call a moment before the watchdog would.
            limit = session.deadline_at is not None and self._seconds_left(session) <= 2
            return await self._end_session(session, reason or ("deadline" if limit else "ended"))

    async def _create_session(
        self,
        persona: Persona,
        metadata: dict[str, object],
        auth: dict[str, object] | None,
        input_mode: InputMode | None,
        check: _Check,
    ) -> SessionGrant:
        self._require_lifespan()
        sid = self._ids.new()
        token = secrets.token_urlsafe(32)
        order = persona.failover.order
        assert order is not None  # Persona preparation resolves inherited orders.
        now = self._clock()
        session = Session(
            sid,
            persona,
            order[0],
            metadata,
            auth=auth,
            status="starting",
            client_token_hash=_hash_token(token),
            input_mode=input_mode or persona.input.mode,
            created_at=now,
            last_heartbeat_at=now,
        )
        async with self._locks.hold(sid):
            if error := await self._admit(session):
                raise SessionStartError(error, "The session limit was reached.", http_status=429)
            self._log("session.created", session)
            try:
                report, runtime_pal_id = await self._preflight.run(
                    persona, check, self._adapters, self._brain, self._env_brain
                )
                persona.failover.order = report.providers
                if runtime_pal_id is not None and persona.providers.tavus is not None:
                    # Pin the verified PAL in this session's private snapshot for failover.
                    persona.providers.tavus.pal_id = runtime_pal_id
                await self._translate_lines(session)
                session.deadline_at = self._clock() + timedelta(seconds=persona.max_session_seconds)
                grant = await self._start_first(session, report.providers, token)
                self._notify(sid, SessionEvent("started"))
                return grant
            except BaseException:
                # The caller never received a capability. Keep any ambiguous attempt
                # tracked, and release the reservation on all definite failures.
                await self._persist_ended_start(session)
                raise

    async def _translate_lines(self, session: Session) -> None:
        """Put the fixed lines the avatar speaks into the persona's language.

        Only a built-in LLM can do this: an application's own brain function expects a user turn
        and may act on it. Without one, or when it fails, the lines are spoken as written.
        """
        persona, brain = session.persona, self._brain
        if persona.language is None or persona.language_instruction == "":
            return
        llms: list[str] = []
        if isinstance(brain, FallbackBrain):
            llms = [
                name
                for name in persona.brain.order or brain._order
                if isinstance(brain._llms.get(name), LLMAdapter)
            ]
        if not llms or not isinstance(brain, FallbackBrain):
            if persona.greeting:
                self._log("language.not_translated", session)
            return
        final = persona.brain.exhausted_line
        if final is None:
            final = brain._line
        if not persona._uses_sdk_brain() or (
            final == _EXHAUSTED_LINE and persona._language_code == "en"
        ):
            final = ""
        greeting, final_line = await asyncio.gather(
            self._translate(session, brain, llms, persona.greeting or ""),
            self._translate(session, brain, llms, final),
        )
        if greeting is not None:
            persona.greeting = greeting
        if final_line is not None:
            persona.brain.exhausted_line = final_line

    async def _translate(
        self, session: Session, brain: FallbackBrain, llms: list[str], text: str
    ) -> str | None:
        """Return ``text`` in the persona's language, or ``None`` to keep it as it is."""
        persona = session.persona
        if persona.language is None or not text.strip():
            return None
        key = (persona.language, text)
        if (known := self._translations.get(key)) is not None:
            self._translations.move_to_end(key)
            return known
        name = language_label(persona.language)
        prompt = (
            f"Translate the user's message into {name}. A voice avatar will say it to the person "
            "it is talking to. Reply with the translation only, as plain text. If the message is "
            f"already in {name}, repeat it exactly. Never answer the message."
        )
        context = BrainContext(
            persona.model_copy(update={"prompt": prompt}),
            "translate-" + uuid.uuid4().hex,
            [{"role": "user", "content": text}],
            {},
            session.provider,
            brain_order=tuple(llms),
            brain_exhausted_line="",
        )
        try:
            async with asyncio.timeout(_TRANSLATION_SECONDS), aclosing(brain(context)) as stream:
                translated = "".join([piece async for piece in stream]).strip()
        except Exception as exc:  # noqa: BLE001 - the call starts whatever the LLM does
            self._log(
                "language.translation_failed",
                session,
                level=logging.WARNING,
                error_class=type(exc).__name__,
            )
            return None
        finally:
            brain._sessions.pop(context.session_id, None)
        self._translations[key] = translated
        if len(self._translations) > _MAX_TRANSLATIONS:
            self._translations.popitem(last=False)
        return translated

    async def _start_first(
        self, session: Session, order: list[ProviderName], token: str
    ) -> SessionGrant:
        failures: list[dict[str, str]] = []
        for provider in order:
            try:
                return await self._start(session, provider, token)
            except _BudgetExceededError:
                raise SessionStartError(
                    "budget_exceeded", "The session limit was reached.", http_status=429
                ) from None
            except (SessionStartError, NotOwnerError):
                raise
            except Exception as exc:  # noqa: BLE001 - classify provider failures
                kind = self._adapters[provider].classify_error(exc)
                failures.append({"provider": provider, "code": kind})
                self._log_start_failure(session, provider, exc)
        raise SessionStartError(
            "providers_failed",
            "No provider could start the session.",
            details=failures,
            http_status=502,
        )

    def _log_start_failure(
        self, session: Session, provider: ProviderName, exc: BaseException
    ) -> None:
        status = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else None
        self._log(
            "provider.start.failed",
            session,
            provider=provider,
            level=logging.WARNING,
            error_class=type(exc).__name__,
            status_code=status,
        )

    def _routes(self) -> None:
        router = self.router

        @router.get("/health")
        async def health() -> dict[str, bool]:
            return {"ok": True}

        @router.post("/sessions", response_model=None)
        async def create(payload: _Create, request: Request) -> dict[str, object] | JSONResponse:
            try:
                self._require_lifespan()
            except SessionStartError as exc:
                return JSONResponse(exc.to_dict(), exc.http_status)
            try:
                auth = (
                    await asyncio.wait_for(self._authorize(request), HOOK_TIMEOUT_SECONDS)
                    if self._authorize
                    else {}
                )
            except TimeoutError as exc:
                self._log_failure("security.authorize_timeout", exc)
                return JSONResponse({"error": "authorize_timeout"}, status_code=503)
            if auth is None:
                raise HTTPException(401, detail={"error": "unauthorized"})
            if payload.persona is None:
                return JSONResponse({"error": "persona_required"}, status_code=422)
            try:
                registered = self.personas.get(payload.persona)
                persona = (
                    self._session_config(registered, "ids")
                    if registered is not None
                    else await self._load_persona(payload.persona)
                )
            except SessionStartError as exc:
                return JSONResponse(exc.to_dict(), exc.http_status)
            except Exception as exc:  # noqa: BLE001 - isolate application hooks
                self._log_failure("persona.loader.failed", exc)
                return JSONResponse({"error": "persona_unavailable"}, status_code=503)
            if persona is None:
                raise HTTPException(404, detail={"error": "persona_not_found"})
            current = asyncio.current_task()
            assert current is not None  # FastAPI runs the route in an ASGI task.
            disconnected = False

            async def watch_disconnect() -> None:
                nonlocal disconnected
                while (await request.receive())["type"] != "http.disconnect":
                    pass
                disconnected = True
                current.cancel()

            watcher = asyncio.create_task(watch_disconnect())
            try:
                grant = await self._create_session(
                    persona,
                    payload.metadata,
                    deepcopy(dict(auth)) if self._authorize else None,
                    payload.input_mode,
                    "ids",
                )
            except asyncio.CancelledError:
                if disconnected:
                    return JSONResponse({"error": "client_disconnected"}, status_code=499)
                raise
            except SessionStartError as exc:
                if exc.code == "providers_failed":
                    raise HTTPException(exc.http_status, detail=exc.to_dict()) from None
                return JSONResponse(exc.to_dict(), exc.http_status)
            finally:
                watcher.cancel()
                await asyncio.gather(watcher, return_exceptions=True)
            return grant.model_dump(mode="json")

        @router.post("/sessions/{sid}/heartbeat")
        async def heartbeat(
            sid: str, request: Request, payload: _Heartbeat | None = None
        ) -> dict[str, object]:
            await self._authorized(sid, _bearer(request))
            quiet = payload.quiet_seconds if payload is not None else None
            async with self._locks.hold(sid):
                # Re-read under the lock: a heartbeat that waited never revives an ended record.
                session = await self._live(sid)
                now = self._clock()
                capable = payload is not None and payload.can_rejoin
                session.can_rejoin = capable
                if capable and session.deadline_at is not None and now >= session.deadline_at:
                    await self._end_session(session, "deadline")
                    raise self._over(session)
                answer: dict[str, object] = {"ok": True}
                ending = self._ending_soon(session)
                ending_event = ending is not None and not session.ending_soon_reported
                if ending is not None:
                    answer["ending_soon"] = {"ends_in_seconds": ending}
                    session.ending_soon_reported = True
                if session.reconnect_until is not None:
                    if now >= session.reconnect_until or not capable:
                        await self._end_session(session, "heartbeat_lost")
                        raise self._over(session)
                    back = not session.network_back
                    session.network_back = True
                    session.last_heartbeat_at = now
                    await self.store.update(session)
                    if back:
                        self._notify(sid, SessionEvent("network_back"))
                    if ending_event:
                        self._notify(sid, SessionEvent("ending_soon", ends_in_seconds=ending))
                    return {**answer, "rejoin": True}
                session.last_heartbeat_at = now
                live = (
                    payload is not None
                    and payload.live_attempt == len(session.attempts)
                    and bool(session.attempts)
                    and session.attempts[-1].stop_state == "none"
                )
                playing = live and payload is not None and not payload.blocked
                live_event = playing and not session.live_reported
                if playing and session.live_since is None:
                    session.live_since = now
                    session.live_reported = True
                if capable:
                    answer["rejoin"] = False
                warning = session.persona.ending_soon_seconds
                seconds_left = self._seconds_left(session)
                if live_event:
                    await self.store.update(session)
                    self._notify(sid, SessionEvent("live", provider=session.provider))
                if quiet is None:
                    if session.persona.idle and sid not in self._old_browsers:
                        self._log("idle.browser_too_old", session, level=logging.WARNING)
                    self._old_browsers.add(sid)
                else:
                    self._old_browsers.discard(sid)
                # A new browser reports silence only for the current live attempt.
                left = (
                    self._idle_left(session, quiet)
                    if quiet is not None and (not capable or live)
                    else None
                )
                if left is not None and left <= 0 and payload is not None and payload.speaking:
                    left = _QUICK_HEARTBEAT_SECONDS  # never cut somebody off in mid-sentence
                await self.store.update(session)
                if ending_event:
                    self._notify(sid, SessionEvent("ending_soon", ends_in_seconds=ending))
                if left is None or left > 0:
                    if quiet is not None:
                        answer.update(self._heartbeat_answer(session, left))
                    if warning is not None and seconds_left > warning:
                        answer["next_seconds"] = min(
                            _QUICK_HEARTBEAT_SECONDS if "next_seconds" in answer else 10,
                            seconds_left - warning,
                        )
                    return answer
                await self._end_session(session, "idle_timeout", settle=False)
                # The provider is stopped in the background: the browser must not wait for it.
                task = asyncio.create_task(self._end_by_id(sid))
                self._background_tasks.add(task)
                task.add_done_callback(self._background_tasks.discard)
                raise self._over(session)

        @router.post("/sessions/{sid}/say")
        async def said(sid: str, payload: _Said, request: Request) -> dict[str, bool]:
            """Record what the browser had the avatar say, in this call only.

            For a line of ``say`` the stored words count, whatever the browser sends. Words of
            its own are untrusted.
            """
            await self._authorized(sid, _bearer(request))
            async with self._locks.hold(sid):
                session = await self._live(sid)
                line = next((item for item in session.lines if item.id == payload.id), None)
                if line is not None and payload.ok:
                    await self._record_line(session, payload.id, line.text, "server")
                elif line is not None:
                    self._log("say.failed", session, level=logging.WARNING)
                elif payload.text is not None and payload.ok:
                    try:
                        text = _line(payload.text)
                    except ValueError:
                        raise HTTPException(422, detail={"error": "invalid_line"}) from None
                    own = sum(turn.said_by == "browser" for turn in session.history)
                    if own >= _MAX_BROWSER_LINES:
                        raise HTTPException(429, detail={"error": "say_limit_reached"})
                    await self._record_line(session, payload.id, text, "browser")
                if line is not None:
                    # Removed last: until then the browser is asked again, and answers again.
                    session.lines.remove(line)
                    await self.store.update(session)
            return {"ok": True}

        @router.post("/sessions/{sid}/failover")
        async def failover(sid: str, payload: _Failover, request: Request) -> dict[str, object]:
            token = _bearer(request)
            await self._authorized(sid, token)
            async with self._locks.hold(sid):
                session = await self._live(sid)
                network = payload.reason == "network"
                if network and (
                    payload.target != payload.from_provider or payload.expected_attempt is None
                ):
                    raise HTTPException(409, detail={"error": "no_provider_left"})
                if session.reconnect_until is not None:
                    now = self._clock()
                    if session.deadline_at is not None and now >= session.deadline_at:
                        await self._end_session(session, "deadline")
                        raise self._over(session)
                    if now >= session.reconnect_until:
                        await self._end_session(session, "heartbeat_lost")
                        raise self._over(session)
                    # The provider was stopped because the user was away, whatever the browser saw
                    # of it: that is no reason to change the provider.
                    network = network or payload.reason not in ("provider_down", "manual")
                cached = session.grants.get(payload.from_provider)
                # The last attempt the browser was given: it never hears of one that failed.
                attempt = getattr(session, "_granted_attempt", 0) or len(session.attempts)
                asked = attempt if payload.expected_attempt is None else payload.expected_attempt
                requested = (asked, payload.from_provider, payload.reason, payload.target)
                repeated = getattr(session, "_failover_request", None) == requested
                # The answer to this request was lost, and its attempt was stopped meanwhile.
                overtaken = asked != attempt and repeated and session.reconnect_until is not None
                if asked != attempt and not overtaken:
                    if (
                        not repeated
                        or cached is None
                        or cached.attempt != attempt
                        or cached.provider != session.provider
                        or session.attempts[-1].stop_state != "none"
                    ):
                        raise HTTPException(409, detail={"error": "stale_attempt"})
                    return SessionGrant(**cached.model_dump(), client_token=token).model_dump(
                        mode="json"
                    )
                if (
                    payload.expected_attempt is None
                    and cached
                    and session.provider != payload.from_provider
                ):
                    return SessionGrant(**cached.model_dump(), client_token=token).model_dump(
                        mode="json"
                    )
                if session.provider != payload.from_provider:
                    if not overtaken:
                        raise HTTPException(409, detail={"error": "provider_mismatch"})
                    network = True  # the switch was made already: return to its provider
                manual = payload.reason == "manual" and not network
                if network and session.rejoins >= 5:
                    raise HTTPException(429, detail={"error": "rejoin_limit_reached"})
                if manual and session.manual_switches >= self._max_switches_per_session:
                    raise HTTPException(429, detail={"error": "switch_limit_reached"})
                # A refused manual switch leaves the call running, so refuse it before anything is
                # stopped: also when the time would run out while the old provider stops.
                needed = _MIN_PROVIDER_SECONDS + (_SWITCH_MARGIN_SECONDS if manual else 0)
                if self._seconds_left(session) < needed:
                    raise HTTPException(409, detail={"error": "deadline_reached"})
                order = session.persona.failover.order
                assert order is not None
                index = order.index(session.provider)
                remaining = order[index + 1 :]
                if manual and not remaining:
                    remaining = list(reversed(order[:index]))
                if network:
                    remaining = [session.provider]
                elif payload.target:
                    allowed = (
                        [name for name in order if name != session.provider]
                        if manual
                        else remaining
                    )
                    target = next((name for name in allowed if name == payload.target), None)
                    if target is None:
                        raise HTTPException(409, detail={"error": "no_provider_left"})
                    remaining = [target]
                if not remaining:
                    if not manual:
                        self._log("network.provider_down", session, level=logging.WARNING)
                    raise HTTPException(409, detail={"error": "no_provider_left"})
                if manual:
                    session.manual_switches += 1
                if network:
                    session.rejoins += 1
                if manual or network:
                    await self.store.update(session)
                if not manual and not network:
                    self._log("network.provider_down", session, level=logging.WARNING)
                self._log(
                    "failover.triggered",
                    session,
                    level=logging.WARNING,
                    reason=payload.reason if payload.reason in _FAILOVER_LOG_REASONS else "other",
                )
                # Brain work belongs to the old attempt: cut it off before switching.
                await self._runs.cancel_session(sid)
                session.ptt_commits = []
                self._close_live_interval(session)
                session._failover_request = requested
                await self._stop_current(session, payload.reason)
                for provider in remaining:
                    try:
                        grant = await self._start(
                            session,
                            provider,
                            token,
                            from_provider=cast(ProviderName, payload.from_provider),
                        )
                    except _BudgetExceededError as exc:
                        self._log("failover.budget_exceeded", session, level=logging.WARNING)
                        raise HTTPException(429, detail={"error": "budget_exceeded"}) from exc
                    except SessionStartError as exc:
                        if network and exc.code == "providers_failed" and index < len(order) - 1:
                            # It may have started: that attempt is counted and looked for until it
                            # is settled. The provider is down, and the next one can still help.
                            break
                        if exc.code in ("providers_failed", "session_store_unavailable"):
                            await self._persist_ended_start(session, notify=True)
                        if manual and isinstance(exc, _DeadlineReachedError):
                            # Unlike the refusal above, the old provider is already stopped.
                            await self._persist_ended_start(session, notify=True)
                            raise HTTPException(
                                409, detail={"error": "switch_out_of_time"}
                            ) from None
                        raise HTTPException(exc.http_status, detail=exc.to_dict()) from None
                    except asyncio.CancelledError:
                        await self._persist_ended_start(session, notify=True)
                        raise
                    except NotOwnerError:
                        raise
                    except Exception as exc:  # noqa: BLE001 - adapter classification handles provider failures
                        self._log_start_failure(session, provider, exc)
                        continue
                    if network:
                        self._log("network.rejoined", session, level=logging.WARNING)
                    self._log("failover.completed", session)
                    self._notify(
                        sid,
                        SessionEvent(
                            "failover",
                            provider=provider,
                            from_provider=order[index],
                            reason=payload.reason,
                        ),
                    )
                    return grant.model_dump(mode="json")
                if network:
                    self._log("network.provider_down", session, level=logging.WARNING)
                    if index == len(order) - 1:
                        await self._end_session(session, "start_failed")
                    elif session.reconnect_until is not None:
                        # A definite refusal can fall through to the next provider.
                        session.reconnect_until = None
                        session.network_back = False
                        await self.store.update(session)
                raise HTTPException(502, detail={"error": "providers_failed"})

        @router.post("/sessions/{sid}/provider-session")
        async def provider_session(
            sid: str, payload: _ProviderSession, request: Request
        ) -> dict[str, bool]:
            """Bind the browser-reported Anam session id after verifying we created it.

            The browser is untrusted: an id is bound only if the provider confirms it carries
            this session's ownership marks, so a forged or foreign id can never be stopped.
            Tavus ids are known server-side from create and are never taken from the browser.
            """
            await self._authorized(sid, _bearer(request))
            if payload.provider != "anam":
                raise HTTPException(409, detail={"error": "not_accepted"})
            provider_id = payload.provider_session_id
            if not _ANAM_SESSION_ID.fullmatch(provider_id):
                raise HTTPException(422, detail={"error": "invalid_provider_session_id"})
            async with self._locks.hold(sid):
                try:
                    await self._bind_anam(sid, provider_id)
                except HTTPException as exc:
                    if exc.status_code == 503 and self._keep_claim(sid, provider_id):
                        await self._recount(sid)
                    raise
                return {"ok": True}

        @router.post("/sessions/{sid}/transcript")
        async def transcript(sid: str, payload: _Turns, request: Request) -> dict[str, bool]:
            await self._authorized(sid, _bearer(request))
            await self._live(sid)
            for turn in payload.turns:
                await self.store.append_turn(
                    sid,
                    TranscriptTurn(turn.role, turn.text, turn.provider, "client", turn.interrupted),
                )
            return {"ok": True}

        @router.post("/sessions/{sid}/turn")
        async def turn(sid: str, payload: _TurnAction, request: Request) -> dict[str, object]:
            """Set the input mode or commit a push-to-talk turn (SPEC §4.2, §5.1 item 12)."""
            await self._authorized(sid, _bearer(request))
            async with self._locks.hold(sid):
                session = await self._live(sid)
                if isinstance(payload, _ModeAction):
                    session.input_mode = payload.mode
                    if payload.mode == "hands_free":
                        session.ptt_commits = []
                elif isinstance(payload, _HoldAction):
                    # What the provider hears from now on is new speech, not an echo.
                    self._runs.hold_started(sid, payload.turn_id, payload.seq)
                    return {"ok": True, "mode": session.input_mode}
                elif isinstance(payload, _CancelAction):
                    # The browser withdrew a commit it could not deliver: it must admit nothing.
                    session.ptt_commits = [
                        c for c in session.ptt_commits if c.turn_id != payload.turn_id
                    ]
                elif session.input_mode == "push_to_talk":
                    now = self._clock()
                    kept = [
                        c
                        for c in session.ptt_commits
                        if c.expires_at > now and c.turn_id != payload.turn_id
                    ]
                    expires = now + timedelta(seconds=_PTT_COMMIT_SECONDS)
                    kept.append(
                        PendingCommit(
                            payload.turn_id,
                            payload.text_sha256,
                            expires,
                            received_at=now,
                            attempt_key=session.attempt_key(),
                        )
                    )
                    session.ptt_commits = kept[-_PTT_MAX_COMMITS:]
                    self._runs.turn_committed(sid, payload.turn_id)
                    self._log(
                        "ptt.committed", session, turn_id=self._log_turn_id(sid, payload.turn_id)
                    )
                await self.store.update(session)
                return {"ok": True, "mode": session.input_mode}

        @router.post("/sessions/{sid}/end")
        async def end(sid: str, request: Request) -> dict[str, object]:
            # navigator.sendBeacon cannot set headers, so the token may also arrive in the
            # body ({"client_token": ...}), as JSON whatever the Content-Type says.
            token = _bearer(request) or await self._body_token(request)
            await self._authorized(sid, token)
            stop = await self._end_by_id(sid)
            if stop is None:
                raise HTTPException(404, detail={"error": "session_not_found"})
            return {"ok": True, "stop": stop}

        @router.get("/sessions/{sid}")
        async def get(sid: str, request: Request) -> dict[str, object]:
            session = await self._authorized(sid, _bearer(request))
            return _SessionGet.model_validate(
                {
                    "id": sid,
                    "persona": session.persona.name,
                    "status": session.status,
                    "provider": session.provider,
                    "attempts": session.attempts,
                    "history": session.history,
                    # The authorize hook's result is server-only; never echo it to the browser.
                    "metadata": {k: v for k, v in session.metadata.items() if k != "auth"},
                    "created_at": session.created_at,
                    "last_heartbeat_at": session.last_heartbeat_at,
                }
            ).model_dump()

        async def brain_route(request: Request) -> object:
            if not self._secret or not hmac.compare_digest(
                _bearer(request).encode("utf-8"), self._secret
            ):
                raise HTTPException(401, detail={"error": "unauthorized"})
            if self._brain is None:
                raise HTTPException(403, detail={"error": "provider_brain"})
            if self._relay is not None and not request.scope.get(RELAYED):
                sid = _request_session(await request.body())
                path = "/brain/v1/chat/completions"
                if sid is not None and (passed := await self._pass_on(request, sid, path)):
                    return passed
            return await self._answer(request)

        for path in (
            "/brain/v1/chat/completions",
            "/brain/chat/completions",
            "/brain/v1/v1/chat/completions",
        ):
            router.add_api_route(path, brain_route, methods=["POST"])

        @router.post("/webhooks/tavus", response_model=None)
        async def tavus_webhook(request: Request) -> dict[str, bool] | Response:
            if not self._callback_secret.strip():
                raise HTTPException(404, detail={"error": "not_found"})
            raw = bytearray()
            async for chunk in request.stream():
                if len(raw) + len(chunk) > _MAX_WEBHOOK_BYTES:
                    raise HTTPException(413, detail={"error": "webhook_too_large"})
                raw.extend(chunk)
            request._body = bytes(raw)  # read in full: it may have to be passed on
            if not verify_signature(
                bytes(raw), request.headers.get("x-tavus-signature"), self._callback_secret
            ):
                self._log_webhook_rejected()
                raise HTTPException(401, detail={"error": "invalid_signature"})
            try:
                event = json.loads(raw)
            except (json.JSONDecodeError, UnicodeDecodeError) as exc:
                self._log_webhook_rejected()
                raise HTTPException(400, detail={"error": "invalid_json"}) from exc
            if not isinstance(event, dict):
                self._log_webhook_rejected()
                raise HTTPException(400, detail={"error": "invalid_json"})
            if self._relay is not None and not request.scope.get(RELAYED):
                # Its owner remembers what it has handled already.
                conversation = str(event.get("conversation_id", ""))
                known = await self.store.find_by_provider_session(conversation)
                if known is not None:
                    passed = await self._pass_on(request, known.id, "/webhooks/tavus")
                    if passed is not None:
                        return passed
            key = "|".join(
                str(event.get(k, "")) for k in ("conversation_id", "event_type", "timestamp")
            )
            if not event.get("timestamp"):
                key += hashlib.sha256(raw).hexdigest()
            if key in self._seen_webhooks:
                return {"ok": True}
            if key in self._webhooks_in_progress:
                raise HTTPException(503, detail={"error": "webhook_pending"})
            self._webhooks_in_progress.add(key)
            try:
                async with asyncio.timeout(_WEBHOOK_HANDLE_SECONDS):
                    await self._handle_webhook(event, key)
            except TimeoutError as exc:
                raise HTTPException(503, detail={"error": "webhook_pending"}) from exc
            finally:
                self._webhooks_in_progress.discard(key)
            # Recorded only after successful processing, so a failed delivery can be retried.
            self._seen_webhooks[key] = None
            self._webhook_progress.pop(key, None)
            if len(self._seen_webhooks) > 10_000:
                self._seen_webhooks.popitem(last=False)
            return {"ok": True}

    async def _answer(self, request: Request) -> Response:
        """Answer an already authenticated provider request with the application brain."""
        assert self._brain is not None
        return await handle_brain(
            request,
            self.store,
            self._brain,
            self._on_transcript,
            self._on_event,
            self._brain_keepalive_seconds,
            self._runs,
            self._consume_commit,
            self._hooks,
            self._brain_first,
            self._brain_idle,
            admission_lock=self._hold_for_brain,
        )

    @asynccontextmanager
    async def _hold_for_brain(self, sid: str) -> AsyncIterator[None]:
        self._check_server(sid)
        async with self._locks.hold(sid):
            yield

    def _check_server(self, sid: str) -> None:
        if self._shared is None:
            self._several.check(sid)

    async def _handle_webhook(self, event: dict[str, object], key: str) -> None:
        kind = event.get("event_type")
        if kind not in ("system.shutdown", "application.transcription_ready"):
            return
        conversation_id = str(event.get("conversation_id", ""))
        if not conversation_id:
            raise HTTPException(400, detail={"error": "invalid_webhook"})
        found = await self.store.find_by_provider_session(conversation_id)
        if found is None:
            raise HTTPException(503, detail={"error": "webhook_pending"})
        properties = event.get("properties")
        props = properties if isinstance(properties, dict) else {}
        async with self._locks.hold(found.id):
            session = await self.store.get(found.id)
            attempt = (
                next(
                    (
                        a
                        for a in session.attempts
                        if a.provider == "tavus" and a.provider_session_id == conversation_id
                    ),
                    None,
                )
                if session is not None
                else None
            )
            if session is None or attempt is None:
                raise HTTPException(503, detail={"error": "webhook_pending"})
            if kind == "system.shutdown":
                if attempt is session.attempts[-1]:
                    self._close_live_interval(session)
                attempt.ended_at = attempt.ended_at or self._clock()
                attempt.stop_state = "confirmed"
                attempt.end_reason = attempt.end_reason or str(
                    props.get("shutdown_reason", "shutdown")
                )
                self._refresh_cleanup(session)
                await self.store.update(session)
                return
            turns = transcript_turns(props.get("transcript", []))
            existing = {getattr(turn, "_delivery_id", None) for turn in session.history}
            start = self._webhook_progress.get(key, 0)
            delivery = hashlib.sha256(key.encode()).hexdigest()
            for index in range(start, len(turns)):
                turn = turns[index]
                turn._delivery_id = f"{delivery}:{index}"
                if turn._delivery_id in existing:
                    continue
                await self.store.append_turn(found.id, turn)
                self._webhook_progress[key] = index + 1
                self._webhook_progress.move_to_end(key)
                if len(self._webhook_progress) > 10_000:
                    self._webhook_progress.popitem(last=False)

    @staticmethod
    def _log_webhook_rejected() -> None:
        _log.warning(
            "webhook.rejected",
            extra={
                "event": "webhook.rejected",
                "session_id": None,
                "provider": "tavus",
                "attempt": None,
            },
        )

    @staticmethod
    async def _body_token(request: Request) -> str:
        try:
            data = json.loads(await request.body() or b"null")
        except (ValueError, RecursionError):
            return ""
        token = data.get("client_token") if isinstance(data, dict) else None
        return token if isinstance(token, str) and token.isascii() else ""

    async def _authorized(self, sid: str, token: str) -> Session:
        """Return the session if ``token`` is its capability token; otherwise 401/404.

        A malformed sid is 404 before anything else (no lock or lookup); a missing token is
        401 before the store is consulted.
        """
        if not _SID.fullmatch(sid):
            raise HTTPException(404, detail={"error": "session_not_found"})
        self._check_server(sid)
        if not token:
            raise HTTPException(401, detail={"error": "unauthorized"})
        session = await self.store.get(sid)
        if session is None:
            raise HTTPException(404, detail={"error": "session_not_found"})
        expected = session.client_token_hash
        if expected is None or not hmac.compare_digest(_hash_token(token), expected):
            self._log("security.client_token.rejected", session, level=logging.WARNING)
            raise HTTPException(401, detail={"error": "unauthorized"})
        return session

    async def _consume_commit(self, sid: str, text_sha256: str) -> str | None:
        """Consume a matching commit while brain admission holds the session lock."""
        session = await self.store.get(sid)
        if session is None or session.status == "ended":
            return None
        now = self._clock()
        key = session.attempt_key()
        match = next(
            (
                c
                for c in reversed(session.ptt_commits)  # the newest, if the same words came twice
                if c.expires_at > now
                # A custom store may not keep the key; switching providers clears commits anyway.
                and getattr(c, "attempt_key", None) in (None, key)
                and hmac.compare_digest(c.text_sha256, text_sha256)
            ),
            None,
        )
        if match is None:
            return None
        # Older turns nobody asked about are over: answering one now would reverse the order.
        later = session.ptt_commits[session.ptt_commits.index(match) + 1 :]
        session.ptt_commits = [c for c in later if c.expires_at > now]
        await self.store.update(session)
        waited = (now - match.received_at).total_seconds() * 1000 if match.received_at else None
        self._log(
            "brain.admitted",
            session,
            turn_id=self._log_turn_id(sid, match.turn_id),
            commit_to_brain_ms=waited,
        )
        return match.turn_id

    def _log_turn_id(self, sid: str, turn_id: str) -> str:
        return hmac.digest(self._log_key, f"{sid}:{turn_id}".encode(), "sha256").hex()

    async def _record_line(
        self, session: Session, line_id: str, text: str, by: Literal["server", "browser"]
    ) -> None:
        """Store words the avatar said for the application, once however often it is reported."""
        delivery = f"say:{line_id}"
        if any(turn._delivery_id == delivery for turn in session.history):
            return
        source: Literal["brain", "client"] = "brain" if by == "server" else "client"
        turn = TranscriptTurn("assistant", text, session.provider, source, said_by=by)
        turn._delivery_id = delivery
        await self.store.append_turn(session.id, turn)
        _dispatch_transcript(self._hooks, self._on_transcript, session.id, turn)

    def _idle_left(self, session: Session, quiet: float) -> float | None:
        """Update the idle state; return the silence left before the call ends, if it is idle.

        ``math.inf`` means idle without an end. The browser knows who speaks, so it reports how
        long the call has been quiet. The server decides, and only while such a report is in its
        hands: between two reports somebody may have begun to speak.
        """
        idle = session.persona.idle
        if idle is None:
            return None
        now = self._clock()
        quiet = min(quiet, (now - session.created_at).total_seconds())
        if session.idle_at is not None and quiet < session.idle_quiet_seconds:
            session.idle_at = None
            session.lines = [line for line in session.lines if not line.while_idle]
            self._notify(session.id, SessionEvent("active"))
        # An answer still being made is not silence, though nobody can hear it yet.
        answering = self._runs.answering(session.id)
        if session.idle_at is None:
            if quiet < idle.after_seconds or answering:
                return None
            session.idle_at, session.idle_quiet_seconds = now, quiet
            left = self._idle_time(session, idle.end_after_seconds, 0)
            self._log("session.idle", session)
            ends_in = left if math.isfinite(left) else None
            self._notify(session.id, SessionEvent("idle", ends_in_seconds=ends_in))
            return left
        # Both have to pass: silence as the browser counts it, and time on this server's clock.
        silent = min(quiet - session.idle_quiet_seconds, (now - session.idle_at).total_seconds())
        left = self._idle_time(session, idle.end_after_seconds, silent)
        return max(left, _QUICK_HEARTBEAT_SECONDS) if answering else left

    def _idle_time(self, session: Session, end_after: float | None, silent: float) -> float:
        if end_after is None:
            return math.inf
        return max(0, min(end_after - silent, self._seconds_left(session)))

    @staticmethod
    def _heartbeat_answer(session: Session, left: float | None) -> dict[str, object]:
        answer: dict[str, object] = {"ok": True}
        if left is not None:
            answer["idle"] = {"ends_in_seconds": left if math.isfinite(left) else None}
        if session.lines:
            answer["say"] = [{"id": line.id, "text": line.text} for line in session.lines]
        # The application has the avatar speak in this call, or probably will now: ask sooner.
        if left is not None or session.lines or any(t.said_by == "server" for t in session.history):
            answer["next_seconds"] = _QUICK_HEARTBEAT_SECONDS
        return answer

    @staticmethod
    def _over(session: Session) -> HTTPException:
        """The answer to a browser whose call is over."""
        detail = {"error": "session_ended"}
        if session.end_reason == "idle_timeout" or (
            session.attempts and session.attempts[-1].end_reason == "idle_timeout"
        ):
            detail["reason"] = "idle_timeout"
        return HTTPException(410, detail=detail)

    async def _live(self, sid: str) -> Session:
        session = await self.store.get(sid)
        if session is None:
            raise HTTPException(404, detail={"error": "session_not_found"})
        # An end that could not be stored counts too: its provider is already being stopped.
        if session.status == "ended" or sid in self._unreported_ends:
            raise self._over(session)
        return session

    async def _bind_anam(self, sid: str, provider_id: str) -> None:
        """Bind a reported Anam call to the attempt it proves to be. The caller holds the lock."""
        session = await self.store.get(sid)
        if session is None:
            raise HTTPException(404, detail={"error": "session_not_found"})
        anam_attempts = [a for a in session.attempts if a.provider == "anam"]
        if any(a.provider_session_id == provider_id for a in anam_attempts):
            return
        if not any(a.provider_session_id is None for a in anam_attempts):
            raise HTTPException(409, detail={"error": "provider_mismatch"})
        # The provider's marker ties even a late registration to its original attempt.
        key = await self._lookup_anam_attempt(session, provider_id)
        if key is None:
            self._log(
                "security.provider_session.foreign_rejected",
                session,
                provider="anam",
                level=logging.WARNING,
            )
            raise HTTPException(403, detail={"error": "not_owned"})
        target = next((a for a in anam_attempts if a.key == key), None)
        if target is None:
            # Ours by both marks, yet no attempt of this session carries the key, so
            # it cannot be the live attempt: stop it (the sweeper retries on failure).
            self._log("provider_session.unknown_attempt", session, provider="anam")
            await self._stop_stray(session.id, "anam", provider_id)
            return
        if target.provider_session_id is not None:
            self._log(
                "provider_session.binding_conflict",
                session,
                provider="anam",
                level=logging.WARNING,
            )
            raise HTTPException(409, detail={"error": "provider_mismatch"})
        target.provider_session_id = provider_id
        if target.stop_state == "abandoned":
            target.stop_state = "pending"  # it exists after all: stop it
        is_current = target is session.attempts[-1] and session.status != "ended"
        if not is_current or target.stop_state != "none":
            await self._stop_attempt(session, target, target.end_reason or "superseded")
        self._refresh_cleanup(session)
        await self.store.update(session)
        self._remember(session)
        return

    async def _recount(self, sid: str) -> None:
        """Have a shared store see whether this call counts against its user's limit."""
        if self._shared is not None and (session := await self.store.get(sid)) is not None:
            await self.store.update(session)

    def _keep_claim(self, sid: str, provider_id: str) -> bool:
        """Go on verifying a reported call that Anam does not show yet.

        The browser retries too, but it may be gone: without this, a call that ended within
        seconds would keep the user's place until its token expired.
        """
        claim = (sid, provider_id)
        if claim in self._claims or sum(s == sid for s, _ in self._claims) >= _MAX_CLAIMS:
            return False

        async def verify() -> None:
            try:
                for delay in self._claim_delays:
                    await asyncio.sleep(delay)
                    try:
                        async with self._locks.hold(sid):
                            self._anam_lookups.pop(sid, None)
                            await self._bind_anam(sid, provider_id)
                    except HTTPException as exc:
                        if exc.status_code == 503:
                            continue
                    except Exception as exc:  # noqa: BLE001 - the sweeper still covers the attempt
                        self._log_failure("provider_session.claim_failed", exc, session_id=sid)
                    return
            finally:
                self._claims.pop(claim, None)

        task = self._claims[claim] = asyncio.create_task(verify())
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)
        return True

    async def _lookup_anam_attempt(self, session: Session, provider_id: str) -> str | None:
        # The session lock joins lookups for the same session. Keep the most recent result
        # (including failures) for the cooldown, bound to the exact id sent to the provider.
        now = self._clock()
        while self._anam_lookups:
            oldest = next(iter(self._anam_lookups.values()))
            if oldest.expires_at > now:
                break
            self._anam_lookups.popitem(last=False)
        lookup = self._anam_lookups.get(session.id)
        if lookup is None:
            key = None
            failed = True
            try:
                key = await self._adapters["anam"].owned_attempt(provider_id, session.id)
                failed = False
            except Exception as exc:  # noqa: BLE001 - cache failed ownership checks too
                self._log(
                    "provider_session.unverifiable",
                    session,
                    provider="anam",
                    level=logging.WARNING,
                    error_class=type(exc).__name__,
                )
            finally:
                lookup = _AnamLookup(
                    provider_id, self._clock() + _ANAM_LOOKUP_INTERVAL, key, failed
                )
                self._anam_lookups[session.id] = lookup
        if lookup.provider_id != provider_id or lookup.failed:
            raise HTTPException(503, detail={"error": "ownership_unverifiable"})
        return lookup.key

    async def _admit(
        self, session: Session
    ) -> Literal["user_session_limit", "budget_exceeded"] | None:
        """Check the creation limits and reserve a session before any provider work."""
        user_id = session.auth.get("user_id") if session.auth is not None else None
        if (
            self._max_sessions_per_user is not None
            and not isinstance(user_id, str)
            and not self._warned_missing_user_id
        ):
            self._warned_missing_user_id = True
            _log.warning(
                "Per-user session limit skipped: authorize must return a string user_id.",
                extra={"event": "security.user_id_missing"},
            )
        if self._shared is not None:
            try:
                return await self._shared.admit(
                    session,
                    limit=self._max_concurrent_sessions,
                    user_limit=self._max_sessions_per_user,
                )
            except TypeError:
                raise  # the application's own values: say so instead of "try again"
            except asyncio.CancelledError:
                await asyncio.shield(self._forget_start(session))
                raise
            except Exception as exc:  # noqa: BLE001 - the store's own errors
                await self._forget_start(session)
                self._log_failure("cluster.store_failed", exc, session_id=session.id)
                raise SessionStartError(
                    "session_store_unavailable",
                    "The session could not be saved.",
                    http_status=503,
                ) from None
        async with self._budget_lock:
            active = await self.store.list_active()
            if self._max_sessions_per_user is not None and isinstance(user_id, str):
                own = [s for s in active if s.auth and s.auth.get("user_id") == user_id]
                unopened = sum(map(self._unopened, own))
                if len(own) - min(unopened, 1) >= self._max_sessions_per_user:
                    return "user_session_limit"
            # _reserve repeats this check when it records each attempt.
            if self._outstanding(active) >= self._max_concurrent_sessions:
                return "budget_exceeded"
            await self.store.create(session)
            return None

    async def _forget_start(self, session: Session) -> None:
        """Free the place of a start whose admission got no answer: it may have been saved."""
        with suppress(Exception):
            async with asyncio.timeout(_STORE_SECONDS):
                await self._mark_ended(session, "start_failed")

    def _seconds_left(self, session: Session) -> int:
        if session.deadline_at is None:
            return session.persona.max_session_seconds
        return int((session.deadline_at - self._clock()).total_seconds())

    def _ending_soon(self, session: Session) -> int | None:
        warning = session.persona.ending_soon_seconds
        left = self._seconds_left(session)
        return left if warning is not None and 0 < left <= warning else None

    @staticmethod
    def _outstanding(active: list[Session], *, starting_sid: str | None = None) -> int:
        """Provider attempts that may still cost money, across every tracked session."""
        return sum(held_units(session, starting=session.id == starting_sid) for session in active)

    async def _reserve(self, session: Session, provider: ProviderName) -> Attempt:
        """Record a new attempt before the provider is asked to create anything.

        Atomic across sessions: the budget is checked and the attempt persisted under one
        lock, so concurrent creates and failovers can never overshoot it. The recorded
        attempt is the recoverable intent; cleanup finds it even if the request dies.
        """
        if self._shared is not None:
            attempt = Attempt(provider, started_at=self._clock())
            session.attempts.append(attempt)
            reserved = False
            try:
                reserved = await self._shared.reserve(session, limit=self._max_concurrent_sessions)
            finally:
                if not reserved:
                    session.attempts.remove(attempt)
            if not reserved:
                raise _BudgetExceededError
            return attempt
        async with self._budget_lock:
            if (
                self._outstanding(await self.store.list_active(), starting_sid=session.id)
                >= self._max_concurrent_sessions
            ):
                raise _BudgetExceededError
            attempt = Attempt(provider, started_at=self._clock())
            session.attempts.append(attempt)
            await self.store.update(session)
            return attempt

    async def _start(
        self,
        session: Session,
        provider: ProviderName,
        token: str,
        *,
        from_provider: ProviderName | None = None,
    ) -> SessionGrant:
        adapter = self._adapters[provider]
        runtime_pal = isinstance(adapter, TavusAdapter) and adapter._needs_runtime_pal(
            session.persona
        )
        seconds = session.persona.max_session_seconds
        if not runtime_pal:
            seconds = min(self._seconds_left(session), seconds)
            if seconds < _MIN_PROVIDER_SECONDS:
                raise _DeadlineReachedError()
        # Greet only until one attempt was created: a failover or switch continues the
        # conversation, and a replayed greeting would talk over the user (SPEC §4.3).
        greet = session.persona.greeting is not None and not any(
            a.created for a in session.attempts
        )
        updates: dict[str, object] = {}
        if seconds != session.persona.max_session_seconds:
            updates["max_session_seconds"] = seconds
        if not greet and session.persona.greeting is not None:
            updates["greeting"] = None
        persona = session.persona.model_copy(update=updates) if updates else session.persona
        attempt = await self._reserve(session, provider)
        self._log("provider.start.requested", session, provider=provider)
        try:
            if runtime_pal and isinstance(adapter, TavusAdapter):
                credentials, seconds = await adapter._start_runtime(session, persona, self._clock)
            else:
                credentials = await adapter.start(session, persona)
        except AmbiguousStartError as exc:
            self._log_start_failure(session, provider, exc.__cause__ or exc)
            await self._compensate_start(session, attempt, exc.provider_session_id)
            if attempt.stop_state in LIVE_STOP_STATES:
                raise SessionStartError(
                    "providers_failed",
                    "Provider startup could not be reconciled.",
                    http_status=502,
                ) from None
            raise
        except asyncio.CancelledError as exc:
            await asyncio.shield(
                self._start_cancelled(
                    session, attempt, before_conversation=isinstance(exc, _PalStartCancelled)
                )
            )
            raise
        except Exception:
            # A definite provider answer: nothing was created, so nothing stays reserved.
            session.attempts.remove(attempt)
            await self.store.update(session)
            raise
        attempt.created = True
        try:
            attempt.provider_session_id = credentials.get("conversation_id")
            start_timeout_ms = persona.failover.start_timeout_ms
            if runtime_pal:
                elapsed = max(0, (self._clock() - attempt.started_at).total_seconds())
                start_timeout_ms = max(1, start_timeout_ms - int(elapsed * 1000))
            attempt.started_at = self._clock()
            order = session.persona.failover.order
            assert order is not None
            camera = session.persona.effective_camera
            grant = _AttemptGrant.model_validate(
                {
                    "session_id": session.id,
                    "persona": session.persona.name,
                    "provider": provider,
                    "attempt": len(session.attempts),
                    "remaining": order[order.index(provider) + 1 :],
                    "credentials": credentials,
                    "client_config": {
                        "start_timeout_ms": start_timeout_ms,
                        "media_stall_ms": session.persona.failover.media_stall_ms,
                        "input_mode": session.input_mode,
                        "camera_to_provider": camera != "off",
                        "camera": camera,
                        "brain_mode": session.persona._brain_mode(provider),
                        "ptt": self._ptt_config(session.persona),
                        "greeting": greet,
                    },
                    "max_session_seconds": seconds,
                    "deadline_at": session.deadline_at,
                }
            )
            result = SessionGrant(**grant.model_dump(), client_token=token)
            session.provider = provider
            session._granted_attempt = len(session.attempts)
            session.reconnect_until = None
            session.network_back = False
            # The browser is waiting for this answer, so it is there: its heartbeats could not
            # be recorded while the session was locked for a slow start or switch.
            session.last_heartbeat_at = self._clock()
            if from_provider is None:
                session.status = "active"
            else:
                session.grants[from_provider] = grant
            await self.store.update(session)
        except (Exception, asyncio.CancelledError) as exc:
            if from_provider is not None:
                session.grants.pop(from_provider, None)
            if provider == "anam" and attempt.provider_session_id is None:
                # Anam only issued a token; the browser could not open a session.
                attempt.stop_state = "abandoned"
                attempt.ended_at = self._clock()
                await self._save_start_cleanup(session)
            else:
                await self._compensate_start(session, attempt, attempt.provider_session_id)
            if isinstance(exc, (asyncio.CancelledError, NotOwnerError)):
                raise
            self._log_failure("session.grant_failed", exc, session_id=session.id)
            raise SessionStartError(
                "session_store_unavailable",
                "The session could not be saved.",
                http_status=503,
            ) from None
        self._remember(session)
        self._log("provider.start.ok", session)
        return result

    async def _persist_ended_start(self, session: Session, *, notify: bool = False) -> None:
        try:
            if notify:
                await self._end_session(session, "start_failed", settle=False)
            else:
                await self._mark_ended(session, "start_failed")
        except Exception as exc:  # noqa: BLE001 - preserve the original startup error
            self._log_failure("session.start_cleanup_save_failed", exc, session_id=session.id)

    async def _start_cancelled(
        self, session: Session, attempt: Attempt, *, before_conversation: bool = False
    ) -> None:
        """Keep a cancelled start's attempt tracked until it is proven stopped.

        An Anam attempt is only a session token that never reached a browser, so no Anam
        session can exist for it. Any other provider may have created a session: it stays
        ``pending`` until the sweeper finds it by its marks (or it can no longer exist).
        """
        attempt.end_reason = "start_cancelled"
        if before_conversation or (
            attempt.provider == "anam" and attempt.provider_session_id is None
        ):
            attempt.stop_state = "abandoned"
            attempt.ended_at = self._clock()
        else:
            await self._compensate_start(session, attempt, attempt.provider_session_id)
        self._log("provider.start.cancelled", session, provider=attempt.provider)
        self._refresh_cleanup(session)
        await self._save_start_cleanup(session)

    async def _compensate_start(
        self, session: Session, attempt: Attempt, provider_session_id: str | None
    ) -> None:
        """Stop a provider session that a failed start may have created.

        The attempt was recorded before the provider call. A returned id binds to it at once;
        otherwise the provider is asked for an open session carrying this attempt's marks.
        Until one is found and stopped the attempt stays ``pending``: it keeps the session
        tracked and counted against the budget, and the sweeper keeps looking for it.
        """
        attempt.end_reason = attempt.end_reason or "start_failed"
        attempt.stop_state = "pending"
        self._refresh_cleanup(session)
        await self._save_start_cleanup(session)
        if provider_session_id is not None:
            attempt.provider_session_id = provider_session_id
        else:
            try:
                async with asyncio.timeout(self._cleanup_deadline_seconds):
                    listed = await self._adapters[attempt.provider].list_active()
            except Exception as list_exc:  # noqa: BLE001 - the sweeper retries discovery
                self._log(
                    "provider.start.unreconciled",
                    session,
                    provider=attempt.provider,
                    level=logging.ERROR,
                    error_class=type(list_exc).__name__,
                )
                listed = list_exc.items if isinstance(list_exc, _IncompleteListingError) else []
            attempt.provider_session_id = next(
                (
                    str(item["provider_session_id"])
                    for item in listed
                    if item.get("session_id") == session.id
                    and item.get("attempt_key") == attempt.key
                    and isinstance(item.get("provider_session_id"), str)
                ),
                None,
            )
        if attempt.provider_session_id is not None:
            attempt.created = True
            self._log(
                "provider.start.compensated",
                session,
                provider=attempt.provider,
                level=logging.WARNING,
            )
            await self._stop_attempt(session, attempt, "start_failed", just_started=True)
        else:
            self._log(
                "provider.start.unreconciled",
                session,
                provider=attempt.provider,
                level=logging.ERROR,
            )
        self._refresh_cleanup(session)
        await self._save_start_cleanup(session)

    async def _save_start_cleanup(self, session: Session) -> None:
        try:
            await self.store.update(session)
        except Exception as exc:  # noqa: BLE001 - still attempt the provider stop
            self._log_failure("session.start_cleanup_save_failed", exc, session_id=session.id)

    async def _stop_stray(self, sid: str, provider: ProviderName, provider_session_id: str) -> bool:
        """Stop a provider session proven ours that matches no attempt of its session.

        Not recorded as an attempt (attempt numbers stay stable); a failed stop is logged and
        the next provider listing finds the session again.
        """
        extra = {"session_id": sid, "provider": provider, "attempt": None}
        try:
            await asyncio.wait_for(
                self._adapters[provider].stop(provider_session_id), self._cleanup_deadline_seconds
            )
        except Exception as exc:  # noqa: BLE001 - retried by the next listing
            self._log_failure("sweeper.orphan_stop_failed", exc, session_id=sid, provider=provider)
            return False
        _log.warning("sweeper.orphan_ended", extra={"event": "sweeper.orphan_ended", **extra})
        self._notify(None, SessionEvent("orphan_ended"))
        return True

    def _notify(self, sid: str | None, event: SessionEvent) -> None:
        """Send ``on_session_event`` in the background: bounded, isolated, never blocking."""
        hook = self._on_event
        if hook is not None:
            self._hooks.dispatch("on_session_event", lambda: hook(sid, event), session_id=sid)

    @staticmethod
    def _ptt_config(persona: Persona) -> dict[str, object]:
        """Return push-to-talk tuning for the providers in the resolved order."""
        order = persona.failover.order
        assert order is not None
        return {
            name: spec.ptt_config(persona) for name, spec in _PROVIDERS.items() if name in order
        }

    async def _stop_current(self, session: Session, reason: str) -> None:
        """Request a confirmed stop of the current attempt; never blocks on provider outages."""
        attempt = session.attempts[-1] if session.attempts else None
        if attempt is not None:
            deadline = asyncio.get_running_loop().time() + _FAILOVER_STOP_SECONDS
            await self._stop_attempt(session, attempt, reason, deadline)
        self._refresh_cleanup(session)
        await self.store.update(session)

    async def _is_elsewhere(self, sid: str) -> bool:
        """True when another server has taken the call, for example while this one was paused."""
        if self._shared is None:
            return False
        try:
            async with asyncio.timeout(_STORE_SECONDS):
                return await self._shared.owned_elsewhere(sid)
        except Exception:  # noqa: BLE001 - without an answer, stopping a call is the safe side
            return False

    async def _stop_attempt(
        self,
        session: Session,
        attempt: Attempt,
        reason: str,
        deadline: float | None = None,
        *,
        just_started: bool = False,
    ) -> bool:
        """Stop one provider attempt with bounded retries; True once the stop is confirmed.

        ``ended_at`` is recorded only on confirmation. A failed or inconclusive stop stays
        ``failed`` and is retried by the sweeper; an attempt whose provider id is not known yet
        stays ``pending`` until it is registered or found by its marks, or the provider-side
        caps make it impossible to exist. All tries share one deadline (event-loop time,
        default now + 20 s), so an unreachable provider cannot hold cleanup indefinitely.
        """
        if attempt.stop_state in ("confirmed", "abandoned"):
            return True
        if not just_started and await self._is_elsewhere(session.id):
            raise NotOwnerError(session.id)
        attempt.end_reason = attempt.end_reason or reason
        if attempt.provider_session_id is None:
            attempt.stop_state = "pending"
            self._log("provider.stop.awaiting_id", session, stopping=attempt)
            return False
        attempt.stop_state = "pending"
        self._log("provider.stop.requested", session, stopping=attempt)
        loop = asyncio.get_running_loop()
        if deadline is None:
            deadline = loop.time() + self._cleanup_deadline_seconds
        delays = self._stop_retry_delays or (0.0,)
        for index, delay in enumerate(delays):
            try:
                await asyncio.wait_for(
                    self._adapters[attempt.provider].stop(attempt.provider_session_id),
                    max(0.0, deadline - loop.time()),
                )
            except Exception as exc:  # noqa: BLE001 - retried here and later by the sweeper
                self._log(
                    "provider.stop.failed",
                    session,
                    stopping=attempt,
                    level=logging.ERROR,
                    error_class=type(exc).__name__,
                    try_number=index + 1,
                )
                if index + 1 < len(delays):
                    if deadline - loop.time() <= delay:
                        break
                    await asyncio.sleep(delay)
                continue
            attempt.stop_state = "confirmed"
            attempt.ended_at = self._clock()
            self._log("provider.stop.ok", session, stopping=attempt)
            if attempt.provider == "anam":
                self._schedule_anam_transcript(session.id, attempt.provider_session_id)
            return True
        attempt.stop_state = "failed"
        return False

    async def _mark_ended(self, session: Session, reason: str) -> None:
        """Persist "ended, still needs cleanup" before any provider call, so an interrupted
        stop (e.g. a bounded shutdown) leaves the session tracked for the sweeper."""
        session.status = "ended"
        session.end_reason = reason
        self._close_live_interval(session)
        if session.attempts:
            last = session.attempts[-1]
            last.end_reason = last.end_reason or reason
        self._refresh_cleanup(session)
        await self.store.update(session)

    async def _end_session(
        self, session: Session, reason: str, *, settle: bool = True
    ) -> Literal["confirmed", "pending"]:
        # The caller holds the session lock. Notify once for a persisted terminal transition.
        if session.status == "ended":
            return await self._settle_stops(session) if settle else "pending"
        self._old_browsers.discard(session.id)
        await self._runs.cancel_session(session.id)
        try:
            await self._mark_ended(session, reason)
        except Exception:
            if await self._is_elsewhere(session.id):
                raise  # it is live there: not ours to stop
            # The store is failing, but the call must not keep running (and costing) for that.
            self._unreported_ends.add(session.id)
            await _together(
                self._stop_attempt(session, attempt, reason) for attempt in session.attempts
            )
            raise
        self._unreported_ends.discard(session.id)
        self._log("session.ended", session, reason=reason)
        if session.lines:
            self._log("say.not_spoken", session, level=logging.WARNING, lines=len(session.lines))
        try:
            return await self._settle_stops(session) if settle else "pending"
        finally:
            self._notify_ended(session)

    def _close_live_interval(self, session: Session) -> None:
        if session.live_since is not None:
            until = min(self._clock(), session.deadline_at or self._clock())
            session.live_seconds += max(0, (until - session.live_since).total_seconds())
            session.live_since = None

    def _notify_ended(self, session: Session) -> None:
        self._notify(
            session.id,
            SessionEvent(
                "ended",
                reason=session.end_reason,
                seconds=session.live_seconds,
                providers=tuple(dict.fromkeys(a.provider for a in session.attempts if a.created)),
            ),
        )

    def _refresh_cleanup(self, session: Session) -> None:
        session.needs_cleanup = any(
            a.stop_state in ("pending", "failed")
            or (a.stop_state == "none" and session.status == "ended")
            for a in session.attempts
        )

    async def _settle_stops(self, session: Session) -> Literal["confirmed", "pending"]:
        """Retry unconfirmed stops of every attempt; give up only when one cannot exist.

        An attempt is settled when its session ended, when it is not the current attempt, or
        when its stop was already requested. Without a provider id it stays ``pending`` (the
        browser may still register it, or a provider listing find it by its marks) until the
        provider-side caps make it impossible to exist, or a listing taken after its token
        expired shows that it was never opened. Then it is ``abandoned``.
        """
        now = self._clock()
        deadline = asyncio.get_running_loop().time() + self._cleanup_deadline_seconds
        unopened = timedelta(seconds=_ANAM_TOKEN_SECONDS + _UNOPENED_GRACE_SECONDS)
        horizon = timedelta(seconds=_ANAM_TOKEN_SECONDS + session.persona.max_session_seconds + 60)

        async def settle(attempt: Attempt) -> None:
            if attempt.stop_state in ("confirmed", "abandoned"):
                return
            if (
                session.status == "ended"
                or attempt is not session.attempts[-1]
                or attempt.stop_state != "none"
            ):
                expired = now - attempt.started_at > horizon
                # Anam only issued a token. Once that expired and a complete listing taken
                # afterwards does not show the call, the browser never opened it.
                listed_at = self._listed_at.get(attempt.provider)
                never_opened = (
                    attempt.provider == "anam"
                    and listed_at is not None
                    and listed_at - attempt.started_at > unopened
                )
                if attempt.provider_session_id is None and (expired or never_opened):
                    attempt.stop_state = "abandoned"
                    attempt.ended_at = now
                    self._log("provider.stop.abandoned_unbound", session, stopping=attempt)
                    return
                stopped = await self._stop_attempt(
                    session, attempt, attempt.end_reason or "cleanup", deadline
                )
                if not stopped and expired:
                    # Never confirmed (e.g. Anam 404 while still listed), but the provider-side
                    # caps have ended it by now: stop retrying and release the budget.
                    attempt.stop_state = "abandoned"
                    attempt.ended_at = now
                    self._log(
                        "provider.stop.expired",
                        session,
                        provider=attempt.provider,
                        level=logging.WARNING,
                    )

        # Together: one unreachable provider must not use up the time to stop another.
        await _together(settle(attempt) for attempt in session.attempts)
        self._refresh_cleanup(session)
        await self.store.update(session)
        if session.status == "ended" and session.id in self._unreported_ends:  # stored at last
            self._unreported_ends.discard(session.id)
            self._notify_ended(session)
        return "pending" if session.needs_cleanup else "confirmed"

    def _schedule_anam_transcript(self, session_id: str, provider_session_id: str) -> None:
        task = asyncio.create_task(self._fetch_anam_transcript(session_id, provider_session_id))
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)

    async def _fetch_anam_transcript(self, session_id: str, provider_session_id: str) -> None:
        try:
            turns = await self._adapters["anam"].fetch_transcript(provider_session_id)
            for turn in turns or []:
                turn.source = "provider"
                await self.store.append_turn(session_id, turn)
        except Exception as exc:  # noqa: BLE001 - background provider fetch must not fail the route
            _log.error(
                "Anam transcript fetch failed",
                extra={
                    "event": "provider.transcript.failed",
                    "session_id": session_id,
                    "provider": "anam",
                    "attempt": None,
                    "error_class": type(exc).__name__,
                },
            )

    async def _bounded(self, items: list[_T], work: Callable[[_T], Awaitable[None]]) -> None:
        """Run ``work`` for every item concurrently, at most ``_cleanup_concurrency`` at once.

        ``work`` must isolate its own failures; one slow item never delays the others beyond
        the concurrency bound.
        """
        semaphore = asyncio.Semaphore(self._cleanup_concurrency)

        async def one(item: _T) -> None:
            async with semaphore:
                await work(item)

        await asyncio.gather(*(one(item) for item in items))

    def _log(
        self,
        event: str,
        session: Session,
        *,
        provider: ProviderName | None = None,
        stopping: Attempt | None = None,
        level: int = logging.INFO,
        **details: object,
    ) -> None:
        extra = {
            "event": event,
            "session_id": session.id,
            "provider": stopping.provider if stopping else provider or session.provider,
            "attempt": (
                next(i for i, a in enumerate(session.attempts, 1) if a is stopping)
                if stopping
                else len(session.attempts)
            ),
            **details,
        }
        _log.log(level, event, extra=extra)

    @staticmethod
    def _log_failure(event: str, exc: BaseException, **context: object) -> None:
        _log.error(
            event,
            extra={
                "event": event,
                "session_id": context.pop("session_id", None),
                "provider": context.pop("provider", None),
                "attempt": None,
                "error_class": type(exc).__name__,
                **context,
            },
        )

    async def sweep(self) -> None:
        """Run one heartbeat and orphan cost-safety pass."""
        await self._sweep_heartbeats()
        await self._sweep_orphans()

    async def _sweep_heartbeats(self) -> None:
        """End sessions with a lost heartbeat or past their deadline; retry unconfirmed stops.

        Sessions are handled concurrently (at most 8 at once) and in isolation: one failing or
        unreachable session never blocks the rest, and each session's stops share a deadline.
        """

        async def sweep_one(session: Session) -> None:
            try:
                await self._sweep_session(session.id)
            except Exception as exc:  # noqa: BLE001 - keep sweeping the other sessions
                self._log_failure("sweeper.session.failed", exc, session_id=session.id)

        try:
            sessions = await self._own_calls()
        except Exception:
            self._store_failed = True
            raise
        if self._store_failed:
            # No heartbeat could be recorded meanwhile: that is not the browsers' silence.
            self._store_failed, self._store_back = False, self._clock()
        await self._bounded(sessions, sweep_one)
        await self._check_replies()

    async def _own_calls(self) -> list[Session]:
        """Return the sessions this server looks after that may still cost money.

        With a shared store that includes calls whose server is gone: they are taken over.
        """
        if self._shared is None or self._relay is None:
            return await self.store.list_active()
        remembered = set(self._running_calls)
        sids = await self._take_calls()
        sessions: list[Session] = []

        async def read(sid: str) -> None:
            try:
                session = await self.store.get(sid)
            except (ValueError, TypeError, KeyError) as exc:
                self._log_failure("cluster.unreadable_record", exc, session_id=sid)
                await self._end_unreadable(sid)
                return
            if session is not None:
                sessions.append(session)
                self._remember(session)

        await self._bounded(sids, read)
        await self._stop_forgotten(remembered.difference(sids))
        return sessions

    async def _end_unreadable(self, sid: str) -> None:
        """Stop a call at its limits although a later version wrote its record."""
        assert self._shared is not None
        remains = await self._shared.salvage(sid)
        now, silence = self._clock(), self._heartbeat_timeout_seconds + self._reconnect_seconds
        if remains is not None and (
            (remains.deadline_at is None or now < remains.deadline_at)
            and remains.last_heartbeat_at is not None
            and (now - remains.last_heartbeat_at).total_seconds() < silence
        ):
            return
        if remains is not None:
            self._running_calls[sid] = set(remains.running)
        stopped = await self._stop_remembered(sid)
        # One without an id cannot be stopped: it keeps its place until the provider ends it.
        ended = remains is None or remains.deadline_at is None or now >= remains.deadline_at
        if stopped and (ended or remains is None or not remains.unnamed):
            await self._shared.forget(sid)

    def _remember(self, session: Session) -> None:
        """Keep the provider calls of a session in mind, in case its record is lost."""
        running = {
            (attempt.provider, attempt.provider_session_id)
            for attempt in session.attempts
            if attempt.provider_session_id and attempt.stop_state in LIVE_STOP_STATES
        }
        if self._shared is not None and running:
            self._running_calls[session.id] = running
        else:
            self._running_calls.pop(session.id, None)

    async def _stop_forgotten(self, sids: set[str]) -> None:
        """Stop provider calls whose record the store has lost: nobody else would.

        It has to be missing for some time, so that a moment with the wrong Redis costs no call.
        """
        assert self._shared is not None
        now = self._clock()
        for sid in self._missing_records.keys() - sids:
            del self._missing_records[sid]
        for sid in sids:
            if await self._shared.known(sid):
                self._missing_records.pop(sid, None)
                self._running_calls.pop(sid, None)  # over, or with another server
                continue
            since = self._missing_records.setdefault(sid, now)
            if (now - since).total_seconds() >= _RECORD_LOST_SECONDS:
                self._log_failure("cluster.record_lost", KeyError(sid), session_id=sid)
                self._lost_call(sid)
                if await self._stop_remembered(sid):
                    self._missing_records.pop(sid, None)

    async def _stop_remembered(self, sid: str) -> bool:
        """Stop the provider calls remembered for a session; ``False`` when one may still run."""
        for call in list(self._running_calls.get(sid, ())):
            if await self._stop_stray(sid, *call):
                self._running_calls[sid].discard(call)
        if self._running_calls.get(sid):
            return False
        self._running_calls.pop(sid, None)
        return True

    async def _discover_unbound(self) -> None:
        now = self._clock()
        elapsed = (
            math.inf
            if self._last_discovery is None
            else (now - self._last_discovery).total_seconds()
        )
        if elapsed >= 300 or (
            elapsed >= _DISCOVERY_INTERVAL_SECONDS
            and any(
                attempt.provider_session_id is None and attempt.stop_state in ("pending", "failed")
                for session in await self._own_calls()
                for attempt in session.attempts
            )
        ):
            await self._sweep_orphans()

    async def _sweep_session(self, sid: str) -> None:
        reason = None
        async with self._locks.hold(sid):
            current = await self.store.get(sid)
            if current is None:
                return
            now = self._clock()
            if sid in self._unreported_ends and current.status != "ended":
                # Its end could not be stored, so for the store it still runs.
                reason = "end_retried"
            elif current.status == "starting":
                # The creator holds this lock for the whole start, so a record still starting
                # here has no live creator (cancelled or crashed): end it and clean up.
                if (now - current.created_at).total_seconds() > _START_EXPIRY_SECONDS:
                    reason = "start_expired"
            elif current.status == "active":
                if current.deadline_at is not None and now >= current.deadline_at:
                    reason = "deadline"
                elif current.reconnect_until is not None:
                    if now >= current.reconnect_until:
                        reason = "heartbeat_lost"
                    elif current.attempts[-1].stop_state == "none":
                        await self._stop_current(current, "heartbeat_lost")
                elif (
                    now - max(current.last_heartbeat_at, self._store_back or _LONG_AGO)
                ).total_seconds() > self._heartbeat_timeout_seconds:
                    if current.can_rejoin and self._reconnect_seconds and current.attempts:
                        until = now + timedelta(
                            seconds=min(self._reconnect_seconds, self._seconds_left(current))
                        )
                        current.reconnect_until = until
                        self._close_live_interval(current)
                        await self.store.update(current)
                        await self._runs.cancel_session(sid)
                        await self._stop_current(current, "heartbeat_lost")
                        self._log("network.lost", current, level=logging.WARNING)
                        self._notify(
                            sid,
                            SessionEvent(
                                "network_lost",
                                ends_in_seconds=max(0, (until - self._clock()).total_seconds()),
                            ),
                        )
                        return
                    reason = "heartbeat_lost"
                if reason is None and not current.ending_soon_reported:
                    ending = self._ending_soon(current)
                    if ending is not None:
                        current.ending_soon_reported = True
                        await self.store.update(current)
                        self._notify(sid, SessionEvent("ending_soon", ends_in_seconds=ending))
            if reason is not None:
                if reason == "heartbeat_lost":
                    self._log("watchdog.heartbeat_lost", current, level=logging.WARNING)
                    if current.reconnect_until is None:
                        self._log("network.lost", current, level=logging.WARNING)
                await self._end_session(current, reason)
            elif current.status == "ended" or current.needs_cleanup:
                await self._settle_stops(current)

    async def _sweep_orphans(self) -> None:
        """Reconcile every owned provider session with the store; stop what must not run.

        Adapters return only sessions carrying both SDK ownership marks, so other apps'
        sessions on a shared account are never touched. A listed session of a session this
        store knows is matched to its attempt by provider id, or by the attempt key in its
        marker (binding an attempt whose id was never registered), and is stopped unless it
        is the live attempt of an active session. A listed session of an unknown SDK session
        younger than the longest session cap plus a grace period may belong to another server
        instance using the same keys, so it is only logged; provider-side caps end it anyway.
        Providers and sessions are isolated: one failure never stops the other cleanups.
        """
        self._last_discovery = listed_at = self._clock()
        providers = list(self._adapters.items())

        async def listing(adapter: ProviderAdapter) -> list[dict[str, object]]:
            async with asyncio.timeout(_LISTING_TIMEOUT_SECONDS):
                return await adapter.list_active()

        listings = await asyncio.gather(
            *(listing(adapter) for _, adapter in providers), return_exceptions=True
        )
        for (provider, _), listed in zip(providers, listings, strict=True):
            complete = not isinstance(listed, BaseException)
            if isinstance(listed, BaseException):
                if not isinstance(listed, Exception):
                    raise listed
                self._log_failure("sweeper.list.failed", listed, provider=provider)
                if not isinstance(listed, _IncompleteListingError):
                    continue
                listed = listed.items

            async def sweep_item(
                item: dict[str, object], provider: ProviderName = provider
            ) -> None:
                nonlocal complete
                try:
                    await self._sweep_listed(provider, item)
                except Exception as exc:  # noqa: BLE001 - keep reconciling the rest
                    complete = False
                    self._log_failure(
                        "sweeper.reconcile_failed",
                        exc,
                        session_id=item.get("session_id"),
                        provider=provider,
                    )

            await self._bounded(listed, sweep_item)
            # A listing filtered by key proves an absence only once it has shown a call of this
            # server: with a wrong key id it never does.
            if getattr(self._adapters[provider], "filtered_listing", False):
                for item in listed:
                    if provider in self._proven_listings:
                        break
                    sid = item.get("session_id")
                    if isinstance(sid, str) and await self.store.get(sid) is not None:
                        self._proven_listings.add(provider)
                complete = complete and provider in self._proven_listings
            if complete:
                self._listed_at[provider] = listed_at

    async def _sweep_listed(self, provider: ProviderName, item: dict[str, object]) -> None:
        """Reconcile one owned provider session from a listing (see :meth:`_sweep_orphans`)."""
        identifier = item.get("provider_session_id")
        if not isinstance(identifier, str):
            return
        sid = item.get("session_id")
        key = item.get("attempt_key")
        tracked = (
            await self.store.get(sid) if isinstance(sid, str) and _SID.fullmatch(sid) else None
        )
        if isinstance(sid, str) and _SID.fullmatch(sid):
            self._check_server(sid)
        if tracked is not None:
            if not await self._handles(tracked.id):
                return  # its own server lists it too
            await self._reconcile_listed(
                tracked.id, provider, identifier, key if isinstance(key, str) else None
            )
            return
        if sid in self._running_calls:
            return  # its record is missing: _stop_forgotten decides
        stale_after = _MAX_SESSION_SECONDS + 120
        created = item.get("created_at")
        if (
            not isinstance(created, datetime)
            or (self._clock() - created).total_seconds() <= stale_after
        ):
            _log.info(
                "sweeper.untracked_session",
                extra={
                    "event": "sweeper.untracked_session",
                    "session_id": sid,
                    "provider": provider,
                    "attempt": None,
                },
            )
            return
        if self._shared is None or await self._shared.first(f"stray:{identifier}", 60):
            await self._stop_stray(str(sid), provider, identifier)

    async def _reconcile_listed(
        self, sid: str, provider: ProviderName, identifier: str, key: str | None
    ) -> None:
        """Match one listed provider session of a tracked session to its attempt and act."""
        async with self._locks.hold(sid):
            session = await self.store.get(sid)
            if session is None:
                return
            attempt = next(
                (
                    a
                    for a in session.attempts
                    if a.provider == provider and a.provider_session_id == identifier
                ),
                None,
            )
            if attempt is None and key is not None:
                attempt = next(
                    (
                        a
                        for a in session.attempts
                        if a.provider == provider and a.key == key and a.provider_session_id is None
                    ),
                    None,
                )
                if attempt is not None:
                    attempt.provider_session_id = identifier
                    if attempt.stop_state == "abandoned":
                        attempt.stop_state = "pending"  # it exists after all: stop it
                    self._log("sweeper.attempt_bound", session, provider=provider)
            if attempt is None:
                if key is None and session.status != "ended":
                    # A marker without an attempt key could be the live attempt: keep it.
                    self._log("sweeper.unkeyed_session", session, provider=provider)
                    return
                await self._stop_stray(sid, provider, identifier)
                return
            live = (
                session.status != "ended"
                and session.reconnect_until is None
                and attempt is session.attempts[-1]
                and attempt.stop_state == "none"
            )
            if live or attempt.stop_state == "confirmed":
                # The live attempt keeps running; a confirmed stop may still be listed briefly.
                await self.store.update(session)
                return
            await self._stop_attempt(session, attempt, attempt.end_reason or "reconciled")
            self._refresh_cleanup(session)
            await self.store.update(session)

    async def _run_loop(self, interval: float, work: Callable[[], Awaitable[None]]) -> None:
        while True:
            try:
                await asyncio.sleep(interval)
                await work()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - watchdogs must survive provider failures
                self._log_failure("cost_safety.pass.failed", exc)

    async def _end_for_shutdown(self, sid: str) -> None:
        async with self._locks.hold(sid):
            current = await self.store.get(sid)
            if current is None:
                return
            await self._end_session(current, "shutdown")

    async def _drain(self) -> None:
        """End every session this process still tracks and try to confirm their stops.

        With a shared store another running server takes the calls instead: the user keeps
        talking, and only a reply that is being spoken is cut off.
        """
        if self._shared is not None:
            await self._hand_calls_over(self._shared)
            return
        await self._runs.cancel_all()
        # All at once: there is no time to wait for a provider that cannot be reached.
        await asyncio.gather(
            *(self._end_one_for_shutdown(session.id) for session in await self.store.list_active())
        )

    async def _end_one_for_shutdown(self, sid: str) -> None:
        try:
            await self._end_for_shutdown(sid)
        except Exception as exc:  # noqa: BLE001 - keep draining the others
            self._log_failure("shutdown.session.failed", exc, session_id=sid)

    async def _hand_calls_over(self, shared: SharedStore) -> None:
        """Give every call to another server, or end it. A store that fails must not prevent that.

        Each step has its own short limit, so that enough of the shutdown's time is left to stop
        what runs at the providers.
        """
        with suppress(TimeoutError):
            async with asyncio.timeout(_STORE_SECONDS):
                await self._runs.cancel_all()
        with suppress(TimeoutError):
            async with asyncio.timeout(1):
                await self._hooks.idle()  # the next server's callbacks come after ours
        try:
            async with asyncio.timeout(_STORE_SECONDS):
                await shared.leaving()
                sids = await self._take_calls()
            # A call somebody is working on waits for its lock; the others move together.
            free = [sid for sid in sids if not self._locks.held(sid)]
            try:
                async with asyncio.timeout(_STORE_SECONDS):
                    kept = await shared.hand_over(free) if free else []
            except Exception as exc:  # noqa: BLE001 - it may have worked, and only its answer is lost
                self._log_failure("cluster.hand_over_failed", exc)
                async with asyncio.timeout(_STORE_SECONDS):
                    kept = list(set(free).intersection(await shared.owned()))
        except Exception as exc:  # noqa: BLE001 - go by our own memory, without the store
            self._log_failure("cluster.hand_over_failed", exc)
            if shared.may_have_lost_calls():
                # Others took them while this one was cut off, unless they were cut off too.
                _log.error(
                    "cluster.calls_left",
                    extra={"event": "cluster.calls_left", "session_ids": [*self._running_calls]},
                )
                return
            await asyncio.gather(*(self._stop_remembered(sid) for sid in [*self._running_calls]))
            return

        async def move_one(sid: str) -> None:
            stays = [sid]
            try:
                async with asyncio.timeout(2 * _STORE_SECONDS), self._locks.hold(sid):
                    stays = await shared.hand_over([sid])
            except Exception as exc:  # noqa: BLE001 - then the call ends here
                self._log_failure("cluster.hand_over_failed", exc, session_id=sid)
            if stays:
                await end_one(sid)
            else:
                self._running_calls.pop(sid, None)

        async def end_one(sid: str) -> None:
            await self._end_one_for_shutdown(sid)
            try:
                async with asyncio.timeout(_STORE_SECONDS):
                    session = await self.store.get(sid)
                    if session is not None:
                        self._remember(session)
            except Exception:  # noqa: BLE001 - what we remember is all there is
                session = None
            if session is None and not await self._is_elsewhere(sid):
                await self._stop_remembered(sid)

        moved = set(free) - set(kept)
        for sid in moved:
            self._running_calls.pop(sid, None)
        if moved:
            _log.info(
                "cluster.calls_handed_over",
                extra={"event": "cluster.calls_handed_over", "count": len(moved)},
            )
        await asyncio.gather(
            *(end_one(sid) for sid in kept), *(move_one(sid) for sid in set(sids) - set(free))
        )

    async def _left_calls(self) -> list[str]:
        if self._shared is None:
            return [session.id for session in await self.store.list_active()]
        # Only this server's calls: the others are not ours to report. Ids say enough.
        async with asyncio.timeout(_STORE_SECONDS):
            return await self._shared.owned()

    async def _shutdown(self) -> None:
        # A verification holds its session's lock while it waits for Anam; the drain needs it.
        claims = tuple(self._claims.values())
        for claim in claims:
            claim.cancel()
        if claims:
            await asyncio.wait(claims, timeout=1)
        try:
            await asyncio.wait_for(self._drain(), self._shutdown_timeout_seconds)
        except Exception as exc:  # noqa: BLE001 - includes the bounded-time TimeoutError
            self._log_failure("shutdown.drain.failed", exc)
        try:
            left = await self._left_calls()
        except Exception as exc:  # noqa: BLE001 - report and finish shutting down
            self._log_failure("shutdown.drain.failed", exc)
            left = []
        # Hooks queued by the drain get what is left of a short grace period, then stop.
        await self._hooks.close(_HOOKS_DRAIN_SECONDS)
        if left:
            _log.error(
                "shutdown.drain.incomplete",
                extra={
                    "event": "shutdown.drain.incomplete",
                    "session_id": None,
                    "provider": None,
                    "attempt": None,
                    "session_ids": left,
                },
            )
        tasks = tuple(self._background_tasks)
        if tasks:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        self._anam_lookups.clear()
        await self._leave_others()
        for adapter in self._owned_adapters:
            try:
                await adapter.aclose()
            except Exception as exc:  # noqa: BLE001 - closing is best effort
                self._log_failure("shutdown.client_close.failed", exc, provider=adapter.name)
        closed_brains: set[int] = set()
        for brain in self._brain_clients:
            if id(brain) in closed_brains:
                continue
            closed_brains.add(id(brain))
            try:
                if callable(close := getattr(brain, "aclose", None)):
                    await close()
            except Exception as exc:  # noqa: BLE001 - close the remaining clients
                self._log_failure("shutdown.brain_close.failed", exc)

    async def _join_others(self) -> None:
        """Start to share calls with other servers. Raises when the store cannot be reached."""
        if self._shared is None:
            self._several.check_start()
            return
        inner = FastAPI(openapi_url=None)
        inner.include_router(self.router)
        self._relay = Relay(
            self._shared,
            inner,
            brain_secret=self._secret.decode("utf-8"),
            run=self._run_for_other,
            taken=self._took_over,
            lost=self._lost_call,
            look=self._look_after_calls,
        )
        await self._shared.open(self._relay.receive)

    async def _leave_others(self) -> None:
        if self._shared is None or self._relay is None:
            return
        await self._relay.close()
        self._relay = None
        try:
            async with asyncio.timeout(_STORE_SECONDS):
                await self._shared.close()
        except Exception as exc:  # noqa: BLE001 - the others notice the silence
            self._log_failure("cluster.leave_failed", exc)

    @asynccontextmanager
    async def lifespan(self, app: FastAPI) -> AsyncIterator[None]:
        """Run cost-safety loops; on shutdown end sessions, confirm stops, close clients.

        Shutdown is bounded (10 s total); sessions whose stop is still unconfirmed are
        logged as ``shutdown.drain.incomplete`` (provider-side caps end them).
        """
        try:
            for persona in self.personas.values():
                anam = persona.providers.anam
                if (
                    "anam" in (persona.failover.order or ())
                    and persona._uses_sdk_brain()
                    and persona._brain_mode("anam") == "provider"
                    and anam is not None
                    and not anam.persona_id
                    and not anam.prompt_override
                ):
                    _log.warning(
                        "Mixed persona %s sends its SDK prompt to hosted Anam. "
                        "Set providers.anam.prompt_override to use a separate prompt.",
                        persona.name,
                        extra={"event": "security.hosted_anam_prompt"},
                    )
            await self._join_others()
            try:
                await asyncio.wait_for(self._sweep_orphans(), _INITIAL_SWEEP_SECONDS)
            except Exception as exc:  # noqa: BLE001 - retain watchdog even if startup sweep fails
                self._log_failure("sweeper.initial.failed", exc)
            self._loop_tasks = {
                asyncio.create_task(self._run_loop(10, self._sweep_heartbeats)),
                asyncio.create_task(self._run_loop(10, self._discover_unbound)),
            }
            yield
        finally:
            for task in self._loop_tasks:
                task.cancel()
            if self._loop_tasks:
                await asyncio.gather(*self._loop_tasks, return_exceptions=True)
            self._loop_tasks.clear()
            await self._shutdown()
            if self._json_handler:
                logging.getLogger("ixylor_persona").removeHandler(self._json_handler)
                self._json_handler.close()
