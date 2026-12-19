"""Cross-package schemas and parser properties."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st
from test_server import brain_body, client, create, fixture

from ixylor_persona.contracts import SCHEMAS, export_contracts
from ixylor_persona.marker import find_marker, make_marker, strip_marker, strip_perception

ROOT = Path(__file__).parents[3]


def test_committed_contracts_match_generated_schemas(tmp_path: Path) -> None:
    export_contracts(tmp_path)
    for name in SCHEMAS:
        assert (ROOT / "contracts" / f"{name}.json").read_bytes() == (
            tmp_path / f"{name}.json"
        ).read_bytes()


@given(st.text(alphabet="0123456789abcdef", min_size=26, max_size=26))
def test_marker_round_trip_and_stripping(hex_id: str) -> None:
    sid = "ps_" + hex_id
    text = "before " + make_marker(sid) + " after"
    assert find_marker(text) == sid
    assert strip_marker(text) == "before  after"
    assert sid not in strip_marker(text)


@given(st.text(alphabet="abcdefghijklmnopqrstuvwxyz 0123456789", max_size=100))
def test_perception_stripping_preserves_untagged_text(text: str) -> None:
    assert strip_perception(text) == text.strip()
    tagged = text + "<user_emotions>hidden</user_emotions>" + text
    assert strip_perception(tagged) == (text + text).strip()


@settings(max_examples=20, deadline=None)
@given(st.text(alphabet="abcdefghijklmnopqrstuvwxyz", min_size=1, max_size=20))
def test_brain_retry_property_never_duplicates_user_turn(text: str) -> None:
    async def run() -> None:
        app, server, _, _, _, _ = fixture()
        async with client(app) as c:
            sid = (await create(c))["session_id"]
            payload = brain_body(sid, text)
            for _ in range(2):
                result = await c.post(
                    "/persona/brain/chat/completions",
                    json=payload,
                    headers={"Authorization": "Bearer secret"},
                )
                assert result.status_code == 200
        session = await server.store.get(sid)
        assert session and len([turn for turn in session.history if turn.role == "user"]) == 1

    asyncio.run(run())


def test_contract_credential_schema_has_both_provider_variants() -> None:
    grant = SCHEMAS["session-grant"]
    variants = grant["properties"]["credentials"]["anyOf"]  # type: ignore[index]
    assert len(variants) == 2


def test_invalid_marker_id_rejected() -> None:
    with pytest.raises(ValueError, match="session_id"):
        make_marker("not-a-session")
