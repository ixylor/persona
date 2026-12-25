"""Anam REST adapter."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Literal

import httpx
from pydantic.alias_generators import to_camel

from .._ownership import CLIENT_LABEL, _hosted_anam_label, owned_anam, owned_anam_mark, parse_time
from ..config import Persona, VoiceDetection
from ..marker import placeholder
from ..models import InputMode, Session, TranscriptTurn
from .base import StopUnconfirmedError, _IncompleteListingError, _read_resource

ANAM_TOKEN_SECONDS = 120
"""Anam session-token lifetime (Anam's minimum); an unused token cannot start a session after it."""
_STOP_DEADLINE_SECONDS = 8.0
"""Longest total wait between stop retries (502 backoff, 503 ``Retry-After``)."""
_STOP_BACKOFF = (0.5, 1.0, 2.0)
_MAX_STOP_RETRIES = 32
_MIN_STOP_RETRY_SECONDS = 0.25
_TRANSCRIPT_RETRY_DELAYS = (1.0, 2.0, 4.0)
"""Waits between transcript fetches while Anam answers ``transcript_in_progress``."""

Sleep = Callable[[float], Awaitable[None]]


def voice_detection_sets(
    detection: VoiceDetection | None, *, english: bool = True
) -> dict[str, dict[str, float]]:
    """Anam ``voiceDetectionOptions`` for each input mode (camelCase, ready to send).

    ``push_to_talk``: configured-or-default sensitivity 0.7 and auto end 0.8, and turn skip 0
    (no silence prompt while the user holds the button). ``hands_free``: the configured values,
    else Anam's defaults (auto end 5, or 2 when not ``english``, skip 15; sensitivity only when
    configured).
    """
    d = detection or VoiceDetection()
    sensitivity = d.end_of_speech_sensitivity
    auto_end = d.silence_before_auto_end_turn_seconds
    hands_free: dict[str, float] = {}
    if sensitivity is not None:
        hands_free["endOfSpeechSensitivity"] = sensitivity
    hands_free["silenceBeforeAutoEndTurnSeconds"] = (
        auto_end if auto_end is not None else 5 if english else 2
    )
    skip = d.silence_before_skip_turn_seconds
    hands_free["silenceBeforeSkipTurnSeconds"] = skip if skip is not None else 15
    return {
        "push_to_talk": {
            "endOfSpeechSensitivity": sensitivity if sensitivity is not None else 0.7,
            "silenceBeforeAutoEndTurnSeconds": auto_end if auto_end is not None else 0.8,
            "silenceBeforeSkipTurnSeconds": 0,
        },
        "hands_free": hands_free,
    }


def persona_voice_detection(persona: Persona) -> dict[str, dict[str, float]]:
    """:func:`voice_detection_sets` for a persona and the language Anam listens for.

    Anam itself waits 5 seconds for more speech in English, and 1 or 2 in other languages.
    """
    cfg = persona.providers.anam
    listens_for = (cfg and cfg.language) or persona._language_code
    english = persona.language is None or listens_for is None or listens_for.startswith("en")
    sets = voice_detection_sets(cfg.voice_detection if cfg else None, english=english)
    own = cfg and cfg.voice_detection and cfg.voice_detection.silence_before_skip_turn_seconds
    if persona.idle and own is None:
        # The application hears about the silence. Anam's own prompts would cost an LLM reply each
        # and make the silence look shorter than it is.
        sets["hands_free"]["silenceBeforeSkipTurnSeconds"] = 0
    return sets


def _retry_after(response: httpx.Response) -> float:
    try:
        return max(0.0, float(response.headers.get("retry-after", "1")))
    except ValueError:
        return 1.0  # an HTTP-date or garbage: wait a short default


class AnamAdapter:
    """Mint Anam tokens and stop Anam sessions."""

    name: Literal["anam"] = "anam"

    def __init__(
        self,
        api_key: str,
        llm_id: str,
        client: httpx.AsyncClient | None = None,
        *,
        api_key_id: str | None = None,
        sleep: Sleep = asyncio.sleep,
        stop_deadline_seconds: float = _STOP_DEADLINE_SECONDS,
    ) -> None:
        self._key = api_key
        self._llm_id = llm_id
        self._api_key_id = api_key_id
        self.filtered_listing = api_key_id is not None
        """True when listings hold only the sessions of one configured key."""
        self._sleep = sleep
        self._stop_deadline_seconds = stop_deadline_seconds
        self._owns_client = client is None
        self._client = client or httpx.AsyncClient(base_url="https://api.anam.ai", timeout=10)

    async def aclose(self) -> None:
        """Close the HTTP client if this adapter created it; a caller-owned client is kept."""
        if self._owns_client:
            await self._client.aclose()

    async def _check_id(self, resource: str, identifier: str) -> httpx.Response:
        return await _read_resource(
            self._client,
            f"https://api.anam.ai/v1/{resource}",
            identifier,
            {"Authorization": f"Bearer {self._key}"},
        )

    def token_body(self, session: Session, persona: Persona) -> dict[str, object]:
        """Build the ephemeral token request."""
        cfg = persona.providers.anam
        if cfg is None:
            raise ValueError("providers.anam missing")
        hosted = persona._brain_mode("anam") == "provider"
        # An earlier created attempt means this one continues the conversation (failover).
        continuing = any(attempt.created for attempt in session.attempts)
        body: dict[str, object] = {
            "name": persona.name,
            "avatarId": cfg.avatar_id,
            "voiceId": cfg.voice_id,
            "llmId": cfg.llm_id if hosted else self._llm_id,
            "systemPrompt": persona._with_language(cfg.prompt_override or persona.prompt)
            if hosted
            else placeholder(session.id, session.attempt_key()),
            "maxSessionLengthSeconds": persona.max_session_seconds,
            "skipGreeting": persona.greeting is None,
            # Replies come only from our brain; fillers would speak while PTT suppresses calls.
            # Unverified field (not in Anam's current token schema); skip-turn 0 is the
            # documented control for silence prompts.
            "useFillerPhrases": False,
        }
        if persona.greeting is not None:
            body["initialMessage"] = persona.greeting
        if cfg.avatar_model:
            body["avatarModel"] = cfg.avatar_model
        if cfg.director_notes and (notes := cfg.director_notes.model_dump(exclude_none=True)):
            body["directorNotes"] = {to_camel(name): value for name, value in notes.items()}
        if language := cfg.language or persona._language_code:
            body["languageCode"] = language
        mode: InputMode = session.input_mode
        detection: dict[str, float] = dict(persona_voice_detection(persona)[mode])
        end = (
            cfg.voice_detection.silence_before_session_end_seconds if cfg.voice_detection else None
        )
        # With idle detection the SDK times the silence: Anam's own limit would end the call first.
        detection["silenceBeforeSessionEndSeconds"] = (
            end if end is not None else 0 if persona.idle else 180
        )
        body["voiceDetectionOptions"] = detection
        if hosted and cfg.persona_id:
            body = {
                "personaId": cfg.persona_id,
                "maxSessionLengthSeconds": persona.max_session_seconds,
                "voiceDetectionOptions": detection,
            }
            if cfg.avatar_id:
                body["avatarId"] = cfg.avatar_id
            if cfg.voice_id:
                body["voiceId"] = cfg.voice_id
            # A saved persona keeps its own prompt: the persona prompt may be private SDK-brain
            # instructions for another provider. Only an explicit override replaces it.
            if cfg.prompt_override:
                body["systemPrompt"] = persona._with_language(cfg.prompt_override)
            if persona.greeting is not None:
                body["initialMessage"] = persona.greeting
            elif continuing:
                # Keep the saved greeting for a first start only; failover continues the talk.
                body["skipGreeting"] = True

        retention = cfg.data_retention
        return {
            "personaConfig": body,
            "sessionOptions": {
                "dataRetention": {
                    "recording": retention.recording,
                    "transcripts": retention.transcripts,
                }
            },
            "clientLabel": _hosted_anam_label(session.id, session.attempt_key())
            if hosted
            else CLIENT_LABEL,
            "maxSessions": 1,
            "expiresInSeconds": ANAM_TOKEN_SECONDS,
        }

    async def start(self, session: Session, persona: Persona) -> dict[str, str]:
        """Mint a browser-safe Anam session token."""
        response = await self._client.post(
            "https://api.anam.ai/v1/auth/session-token",
            json=self.token_body(session, persona),
            headers={"Authorization": f"Bearer {self._key}"},
        )
        response.raise_for_status()
        data = response.json()
        token = data.get("sessionToken") if isinstance(data, dict) else None
        if not isinstance(token, str) or not token:
            raise ValueError("Anam returned no session token")
        return {"type": "anam", "session_token": token}

    async def stop(self, provider_session_id: str) -> None:
        """Stop a billable Anam session; return only once Anam confirmed it.

        200 confirms (Anam answers 200 for an already-ended session too). 404 is inconclusive
        (no such session, or one still running without an engine host): the session is looked
        up and counts as stopped only if it has an ``endTime``, else
        :class:`StopUnconfirmedError`. 502 is retried with backoff, 503 after ``Retry-After``,
        within a bounded retry window; anything else raises.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self._stop_deadline_seconds
        backoff = iter(_STOP_BACKOFF)
        url = f"https://api.anam.ai/v1/sessions/{provider_session_id}/stop"
        headers = {"Authorization": f"Bearer {self._key}"}
        response = await self._client.post(url, headers=headers)
        for _ in range(_MAX_STOP_RETRIES):
            if response.status_code == 404:
                await self._confirm_ended(provider_session_id)
                return
            delay: float | None = None
            if response.status_code == 502:
                delay = next(backoff, None)
            elif response.status_code == 503:
                delay = max(_MIN_STOP_RETRY_SECONDS, _retry_after(response))
            if delay is None or delay >= deadline - loop.time():
                break
            async with asyncio.timeout_at(deadline):
                await self._sleep(delay)
                response = await self._client.post(url, headers=headers)
        if response.status_code == 404:
            await self._confirm_ended(provider_session_id)
        else:
            response.raise_for_status()

    async def _confirm_ended(self, provider_session_id: str) -> None:
        """After an inconclusive stop, succeed only if Anam reports the session ended."""
        try:
            response = await self._client.get(
                f"https://api.anam.ai/v1/sessions/{provider_session_id}",
                headers={"Authorization": f"Bearer {self._key}"},
            )
            response.raise_for_status()
            data = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise StopUnconfirmedError("Anam stop 404 and session lookup failed") from exc
        if not isinstance(data, dict) or data.get("endTime") is None:
            raise StopUnconfirmedError("Anam stop 404 and session not ended")

    async def verify_owner(self, provider_session_id: str, session_id: str) -> bool:
        """Ask Anam whether a session carries both SDK ownership marks for ``session_id``.

        HTTP errors, including 404, raise so the caller can retry later: live testing showed
        Anam answers 404 for a session created moments ago, so 404 is not proof it is foreign.
        Nothing is ever bound without positive proof, so retrying is safe.
        """
        response = await self._client.get(
            f"https://api.anam.ai/v1/sessions/{provider_session_id}",
            headers={"Authorization": f"Bearer {self._key}"},
        )
        response.raise_for_status()
        data = response.json()
        return isinstance(data, dict) and owned_anam(data) == session_id

    async def owned_attempt(self, provider_session_id: str, session_id: str) -> str | None:
        """Return the attempt key Anam reports for a session proven ours for ``session_id``.

        ``None`` means not ours (or a marker without an attempt key). HTTP errors, including
        404, raise so the caller retries: Anam may not show a just-created session yet.
        """
        response = await self._client.get(
            f"https://api.anam.ai/v1/sessions/{provider_session_id}",
            headers={"Authorization": f"Bearer {self._key}"},
        )
        response.raise_for_status()
        data = response.json()
        mark = owned_anam_mark(data) if isinstance(data, dict) else None
        return mark[1] if mark is not None and mark[0] == session_id else None

    async def fetch_transcript(self, provider_session_id: str) -> list[TranscriptTurn] | None:
        """Fetch Anam's transcript for provider reconciliation, keeping its timing fields.

        Anam reports transcripts asynchronously: while it answers 404
        ``transcript_in_progress`` the fetch is retried a few times (bounded). Any other 404
        (not recorded, no report) or a 410 (deleted) means there is none: ``None``.
        """
        delays = iter(_TRANSCRIPT_RETRY_DELAYS)
        while True:
            response = await self._client.get(
                f"https://api.anam.ai/v1/sessions/{provider_session_id}/transcript",
                headers={"Authorization": f"Bearer {self._key}"},
            )
            if response.status_code == 404 and "transcript_in_progress" in response.text:
                delay = next(delays, None)
                if delay is None:
                    return None
                await self._sleep(delay)
                continue
            if response.status_code in (404, 410):
                return None
            break
        response.raise_for_status()
        data = response.json()
        entries = data if isinstance(data, list) else data.get("messages", [])
        turns: list[TranscriptTurn] = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            role = entry.get("role")
            text = entry.get("message", entry.get("content"))
            if role in ("user", "persona", "assistant") and isinstance(text, str):
                turns.append(
                    TranscriptTurn(
                        "user" if role == "user" else "assistant",
                        text,
                        "anam",
                        "provider",
                        bool(entry.get("wasInterrupted", entry.get("interrupted", False))),
                        provider_meta=_anam_meta(entry),
                    )
                )
        return turns

    def classify_error(self, exc: Exception) -> Literal["failover", "config", "fatal"]:
        """Classify credential creation failures."""
        if isinstance(exc, (httpx.TimeoutException, httpx.NetworkError)):
            return "failover"
        if isinstance(exc, httpx.HTTPStatusError):
            status = exc.response.status_code
            if status in (402, 429) or status >= 500:  # no credit left, too many calls, down
                return "failover"
            if status in (400, 401, 403, 422):
                return "config"
        return "fatal"

    async def account_active_count(self) -> int:
        """Read the account-wide active session count, including other apps' sessions."""
        response = await self._client.get(
            "https://api.anam.ai/v1/sessions/concurrency",
            headers={"Authorization": f"Bearer {self._key}"},
        )
        response.raise_for_status()
        data = response.json()
        active = data.get("active", 0) if isinstance(data, dict) else 0
        return active if isinstance(active, int) else 0

    async def list_active(self, *, max_pages: int = 50) -> list[dict[str, object]]:
        """List open Anam sessions that this SDK provably created.

        Asks Anam for active sessions matching the SDK client label (``active=true``,
        ``search=ixylor-persona``, plus ``apiKeyId`` when configured) and pages through
        ``meta``. The server filter only narrows the listing: every entry must still carry
        both ownership marks and no ``endTime``. No age cutoff: an old session that is still
        active is still returned. Sessions of other apps on the same account never are.
        """
        owned: list[dict[str, object]] = []
        params: dict[str, str] = {"active": "true", "search": CLIENT_LABEL}
        if self._api_key_id:
            params["apiKeyId"] = self._api_key_id
        for page in range(1, max_pages + 1):
            response = await self._client.get(
                "https://api.anam.ai/v1/sessions",
                params={"perPage": 100, "page": page, **params},
                headers={"Authorization": f"Bearer {self._key}"},
            )
            response.raise_for_status()
            data = response.json()
            entries = data.get("data") if isinstance(data, dict) else None
            if not isinstance(entries, list):
                break
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                mark = owned_anam_mark(entry)
                identifier = entry.get("id")
                if mark and isinstance(identifier, str) and entry.get("endTime") is None:
                    # Live listings carry `startTime`; `createdAt` is a fallback.
                    created = parse_time(entry.get("startTime")) or parse_time(
                        entry.get("createdAt")
                    )
                    owned.append(
                        {
                            "provider_session_id": identifier,
                            "session_id": mark[0],
                            "attempt_key": mark[1],
                            "created_at": created,
                        }
                    )
            meta = data.get("meta")
            if not isinstance(meta, dict) or "next" not in meta:
                break
            if meta["next"] is None:
                last = meta.get("lastPage")
                if type(last) is not int or last <= page:
                    return owned
                break
            if not entries or type(meta["next"]) is not int or meta["next"] != page + 1:
                break
        raise _IncompleteListingError("Anam", owned)


def _anam_meta(entry: dict[object, object]) -> dict[str, object]:
    """Anam's own timing and interruption fields of one transcript message."""
    meta: dict[str, object] = {}
    if isinstance(entry.get("timestamp"), str):
        meta["timestamp"] = entry["timestamp"]
    duration = entry.get("speakingDurationSeconds")
    if isinstance(duration, (int, float)) and not isinstance(duration, bool):
        meta["speaking_duration_seconds"] = duration
    if isinstance(entry.get("wasInterrupted"), bool):
        meta["was_interrupted"] = entry["wasInterrupted"]
    return meta
