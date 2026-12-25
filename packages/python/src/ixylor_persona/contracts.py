"""JSON Schemas for browser and server API contracts."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel, SkipValidation

from .config import ProviderName
from .models import SessionGrant


class _ErrorBody(BaseModel):
    error: str
    message: str | None = None
    provider: ProviderName | None = None
    field: str | None = None
    reason: str | None = Field(
        default=None,
        description="session_ended only: idle_timeout when the call was ended for silence.",
    )
    details: list[dict[str, str]] | None = None


class _ErrorDetail(BaseModel):
    detail: _ErrorBody


class _ErrorResponse(RootModel[_ErrorBody | _ErrorDetail]):
    # Preserve the required array for existing schema readers. Each branch has its own.
    model_config = ConfigDict(json_schema_extra={"required": []})


class _TranscriptTurn(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    role: Literal["user", "assistant"]
    text: str
    provider: SkipValidation[ProviderName]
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
    said_by: Literal["server", "browser", "provider"] | None = Field(
        default=None,
        description=(
            "Set when the application had the avatar say these words, from its server or in the "
            "browser (untrusted)."
        ),
    )


class _Attempt(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    provider: SkipValidation[ProviderName]
    provider_session_id: str | None
    started_at: datetime
    ended_at: datetime | None
    end_reason: str | None


class _SessionGet(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    persona: str
    status: Literal["starting", "active", "ended"]
    provider: SkipValidation[ProviderName]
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


class _TurnHold(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["hold"]
    turn_id: str = Field(
        pattern=r"^[A-Za-z0-9_-]{1,64}$",
        description="The user began this turn; earlier answers are not for what is heard now.",
    )
    seq: int | None = Field(
        default=None, ge=0, description="Counts the holds, so a delayed one is recognised."
    )


class _TurnRequest(RootModel[_TurnMode | _TurnCommit | _TurnCancel | _TurnHold]):
    root: _TurnMode | _TurnCommit | _TurnCancel | _TurnHold = Field(discriminator="action")


class _TurnResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ok: Literal[True]
    mode: Literal["hands_free", "push_to_talk"]


class _Heartbeat(BaseModel):
    """Body of ``POST /sessions/{sid}/heartbeat``; browsers before 0.4.5 send none."""

    can_rejoin: bool = False
    live_attempt: int | None = Field(default=None, ge=1, description="Attempt playing now.")
    speaking: bool = Field(default=False, description="Somebody is speaking right now.")
    blocked: bool = Field(default=False, description="The page waits for a tap to play sound.")
    quiet_seconds: float | None = Field(
        default=None,
        ge=0,
        allow_inf_nan=False,
        description=(
            "How long nobody has spoken in this call, not counting time in which somebody or "
            "something held the clock. The server decides what follows from it."
        ),
    )


class _Idle(BaseModel):
    ends_in_seconds: float | None = Field(
        description="Silence left before the server ends the call; null when it will not."
    )


class _EndingSoon(BaseModel):
    ends_in_seconds: float = Field(ge=0)


class _Line(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9]{1,64}$")
    text: str


class _HeartbeatAnswer(BaseModel):
    ok: Literal[True]
    idle: _Idle | None = Field(default=None, description="Present while the call is idle.")
    rejoin: bool | None = Field(
        default=None, description="Whether the provider was stopped and must be rejoined."
    )
    ending_soon: _EndingSoon | None = None
    say: list[_Line] | None = Field(
        default=None,
        description="Words the avatar must say, in order, repeated until reported to /say.",
    )
    next_seconds: float | None = Field(
        default=None, description="When to send the next heartbeat, if not after 10 seconds."
    )


class _Said(BaseModel):
    """Body of ``POST /sessions/{sid}/say``: what the browser had the avatar say."""

    id: str = Field(
        pattern=r"^[a-z0-9]{1,64}$",
        description="Id of a line from the heartbeat, or a new one made by the browser.",
    )
    text: str | None = Field(
        default=None, max_length=4000, description="The words, for a line of the browser's own."
    )
    ok: bool = Field(default=True, description="False when the avatar could not say the line.")


SCHEMAS: dict[str, dict[str, object]] = {
    "session-grant": SessionGrant.model_json_schema(),
    "error-body": _ErrorResponse.model_json_schema(),
    "transcript-turn": _TranscriptTurn.model_json_schema(),
    "session-get": _SessionGet.model_json_schema(),
    "turn-request": _TurnRequest.model_json_schema(),
    "turn-response": _TurnResponse.model_json_schema(),
    "heartbeat-request": _Heartbeat.model_json_schema(),
    "heartbeat-response": _HeartbeatAnswer.model_json_schema(),
    "say-request": _Said.model_json_schema(),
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
