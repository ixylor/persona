"""Optional structured JSON logging support."""

import json
import logging


class _JsonFormatter(logging.Formatter):
    """Format SDK event records without sensitive request data."""

    def format(self, record: logging.LogRecord) -> str:
        """Encode a structured log record."""
        return json.dumps(
            {
                "level": record.levelname,
                "message": record.getMessage(),
                "event": getattr(record, "event", None),
                "session_id": getattr(record, "session_id", None),
                "provider": getattr(record, "provider", None),
                "attempt": getattr(record, "attempt", None),
            }
        )


def _install_json_handler() -> logging.Handler:
    handler = logging.StreamHandler()
    handler.setFormatter(_JsonFormatter())
    logging.getLogger("ixylor_persona").addHandler(handler)
    return handler
