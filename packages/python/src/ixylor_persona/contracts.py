"""JSON Schemas for browser and server API contracts."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel

from .config import ProviderName


class _AnamCredentials(BaseModel):
    type: Literal["anam"]
    session_token: str


class _TavusCredentials(BaseModel):
    type: Literal["tavus"]
    conversation_id: str
    room_url: str
    meeting_token: str


class _ClientConfig(BaseModel):
    start_timeout_ms: int
    media_stall_ms: int
    input_mode: Literal["hands_free", "push_to_talk"]
    camera_to_provider: bool
    ptt: dict[str, object] = Field(
        description=(
            "Provider push-to-talk tuning. 'anam': {push_to_talk, hands_free}, each a camelCase "
            "Anam voiceDetectionOptions object (endOfSpeechSensitivity?, "
            "silenceBeforeAutoEndTurnSeconds, silenceBeforeSkipTurnSeconds) to send via the "
            "persona_config data message when that mode becomes effective. 'tavus': "
            "{participant_pause_sensitivity}. Unknown or missing entries mean no tuning."
        )
    )
    greeting: bool = Field(
        default=False,
        description=(
            "True only when this attempt speaks the persona greeting (no earlier attempt of the "
            "session was created). Missing means false."
        ),
    )


class _SessionGrant(BaseModel):
    session_id: str = Field(pattern=r"^ps_[a-f0-9]{26}$")
    persona: str
    provider: ProviderName
    attempt: int
    remaining: list[ProviderName]
    credentials: _AnamCredentials | _TavusCredentials
    client_config: _ClientConfig
    max_session_seconds: int = Field(ge=0)
    deadline_at: datetime
    client_token: str = Field(
        min_length=32,
        description=(
            "Per-session capability token. Send as 'Authorization: Bearer <token>' on every "
            'later session route; /end also accepts it as {"client_token": ...} in the body. '
            "Unchanged across failover."
        ),
    )


class _ErrorBody(BaseModel):
    error: str
    details: list[dict[str, str]] | None = None


class _TranscriptTurn(BaseModel):
    role: Literal["user", "assistant"]
    text: str
    provider: ProviderName
    source: Literal["brain", "client", "provider"]
    interrupted: bool
    ts: datetime
    provider_meta: dict[str, object] | None = Field(
        default=None,
        description=(
            "source 'provider' only: the provider's own timing and interruption fields "
            "(Anam timestamp, speaking_duration_seconds, was_interrupted; Tavus timestamp, "
            "seconds_from_start, duration, inference_id). Not part of the brain history."
        ),
    )


class _Attempt(BaseModel):
    provider: ProviderName
    provider_session_id: str | None
    started_at: datetime
    ended_at: datetime | None
    end_reason: str | None


class _SessionGet(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    persona: str
    status: Literal["active", "ended"]
    provider: ProviderName
    attempts: list[_Attempt]
    history: list[_TranscriptTurn]
    metadata: dict[str, object]
    created_at: datetime
    last_heartbeat_at: datetime


class _TurnMode(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["mode"]
    mode: Literal["hands_free", "push_to_talk"]


class _TurnCommit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["commit"]
    turn_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    text_sha256: str = Field(
        pattern=r"^[0-9a-f]{64}$",
        description=(
            "Lowercase hex SHA-256 of the UTF-8 canonical committed text (NFC, whitespace "
            "runs collapsed to one space, trimmed; fixtures in ptt-canonical.json). Admits "
            "one brain call within 30 s."
        ),
    )


class _TurnCancel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["cancel"]
    turn_id: str = Field(
        pattern=r"^[A-Za-z0-9_-]{1,64}$",
        description="Withdraw this turn's pending commit; it then admits no brain call.",
    )


class _TurnRequest(RootModel[_TurnMode | _TurnCommit | _TurnCancel]):
    root: _TurnMode | _TurnCommit | _TurnCancel = Field(discriminator="action")


class _TurnResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ok: Literal[True]
    mode: Literal["hands_free", "push_to_talk"]


SCHEMAS: dict[str, dict[str, object]] = {
    "session-grant": _SessionGrant.model_json_schema(),
    "error-body": _ErrorBody.model_json_schema(),
    "transcript-turn": _TranscriptTurn.model_json_schema(),
    "session-get": _SessionGet.model_json_schema(),
    "turn-request": _TurnRequest.model_json_schema(),
    "turn-response": _TurnResponse.model_json_schema(),
}


def export_contracts(directory: str | Path) -> None:
    """Write the cross-package JSON Schema files to a directory."""
    path = Path(directory)
    path.mkdir(parents=True, exist_ok=True)
    for name, schema in SCHEMAS.items():
        # LF on every OS, matching the repository's eol=lf, so exports are byte-identical.
        (path / f"{name}.json").write_text(
            json.dumps(schema, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n"
        )
