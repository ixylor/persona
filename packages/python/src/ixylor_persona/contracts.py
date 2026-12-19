"""JSON Schemas for browser and server API contracts."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel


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
    ptt: dict[str, object]


class _SessionGrant(BaseModel):
    session_id: str = Field(pattern=r"^ps_[a-f0-9]{26}$")
    persona: str
    provider: Literal["anam", "tavus"]
    attempt: int
    remaining: list[Literal["anam", "tavus"]]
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
    provider: Literal["anam", "tavus"]
    source: Literal["brain", "client", "provider"]
    interrupted: bool
    ts: datetime


class _Attempt(BaseModel):
    provider: Literal["anam", "tavus"]
    provider_session_id: str | None
    started_at: datetime
    ended_at: datetime | None
    end_reason: str | None


class _SessionGet(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    persona: str
    status: Literal["active", "ended"]
    provider: Literal["anam", "tavus"]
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
        (path / f"{name}.json").write_text(
            json.dumps(schema, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
