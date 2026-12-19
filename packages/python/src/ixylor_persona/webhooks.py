"""Tavus webhook authentication and parsing."""

import hashlib
import hmac
import re

_HEX_SHA256 = re.compile(r"[0-9a-f]{64}")


def verify_signature(body: bytes, signature: str | None, secret: str) -> bool:
    """Verify a hex HMAC-SHA256 of the raw request bytes; malformed signatures are False.

    Anything other than 64 hex digits (non-hex, wrong length, non-ASCII, surrounding
    whitespace) is rejected before comparing, so a bad header never raises.
    """
    if signature is None or not secret or not _HEX_SHA256.fullmatch(signature.lower()):
        return False
    expected = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected.encode("ascii"), signature.lower().encode("ascii"))
