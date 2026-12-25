"""Optional structured JSON logging support."""

import json
import logging
import re

_SAFE_EXTRAS = (
    "generation_id",
    "llm",
    "kind",
    "status",
    "released",
    "from_llm",
    "to_llm",
    "sticky",
    "failures",
    "cooldown_s",
    "tried",
    "reason",
    "error_class",
    "try_number",
    "hook",
    "turn_id",
    "first_token_ms",
    "total_ms",
    "commit_to_brain_ms",
    "status_code",
    "session_ids",
    "count",
    "lines",
)
"""Extra fields copied into JSON output: identifiers, counters and durations only.

Allowlisted rather than copying every extra, so user text, request bodies and secrets passed
as ``extra`` can never reach JSON logs."""
_TOKEN = re.compile(r"[A-Za-z0-9_.:-]{1,64}")
"""A string extra is kept only if it looks like an identifier, never like free text."""


def _safe(value: object) -> bool:
    if value is None or isinstance(value, (bool, int, float)):
        return True
    if isinstance(value, str):
        return _TOKEN.fullmatch(value) is not None
    if isinstance(value, list):
        return all(isinstance(item, str) and _TOKEN.fullmatch(item) for item in value)
    return False


class _JsonFormatter(logging.Formatter):
    """Format SDK event records without sensitive request data."""

    def format(self, record: logging.LogRecord) -> str:
        """Encode a structured log record with allowlisted extras (timing, ids, reasons)."""
        data: dict[str, object] = {
            "level": record.levelname,
            "message": record.getMessage(),
            "event": getattr(record, "event", None),
            "session_id": getattr(record, "session_id", None),
            "provider": getattr(record, "provider", None),
            "attempt": getattr(record, "attempt", None),
        }
        for key in _SAFE_EXTRAS:
            value = getattr(record, key, None)
            if value is not None and _safe(value):
                data[key] = value
        return json.dumps(data)


def _install_json_handler() -> logging.Handler:
    handler = logging.StreamHandler()
    handler.setFormatter(_JsonFormatter())
    logging.getLogger("ixylor_persona").addHandler(handler)
    return handler
