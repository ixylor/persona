"""Ownership rule: cleanup never touches a provider session the SDK cannot prove it created."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import httpx
import pytest
import respx
from hypothesis import given
from hypothesis import strategies as st

from ixylor_persona._ownership import CLIENT_LABEL, owned_anam, owned_tavus, parse_time
from ixylor_persona.providers.anam import AnamAdapter
from ixylor_persona.providers.tavus import TavusAdapter

SID = "ps_" + "a" * 26
MARKED = f"You are a voice avatar. Replies are generated externally. [[psdk:{SID}]]"
NOW = datetime(2026, 12, 19, 12, 0, tzinfo=UTC)
SESSIONS = "https://api.anam.ai/v1/sessions"
CONVERSATIONS = "https://tavusapi.com/v2/conversations"


def tavus_entry(**overrides: object) -> dict[str, object]:
    entry: dict[str, object] = {
        "conversation_id": "c1",
        "conversation_name": SID,
        "conversational_context": MARKED,
        "status": "active",
        "created_at": "2026-12-19T11:59:00.000000Z",
    }
    entry.update(overrides)
    return entry


def anam_entry(**overrides: object) -> dict[str, object]:
    entry: dict[str, object] = {
        "id": "a1",
        "clientLabel": CLIENT_LABEL,
        "personaConfig": {"systemPrompt": MARKED},
        "endTime": None,
        "createdAt": (NOW - timedelta(minutes=1)).isoformat(),
    }
    entry.update(overrides)
    return entry


# --- predicates -------------------------------------------------------------


def test_tavus_session_with_both_marks_is_owned() -> None:
    assert owned_tavus(tavus_entry()) == SID


@pytest.mark.parametrize(
    "overrides",
    [
        {"conversation_name": "other-app-call"},
        {"conversation_name": "ps_short"},
        {"conversation_name": None},
        {"conversational_context": "Another app's context"},
        {"conversational_context": None},
        {"conversational_context": MARKED.replace("a" * 26, "b" * 26)},
    ],
)
def test_tavus_session_missing_a_mark_is_not_owned(overrides: dict[str, object]) -> None:
    assert owned_tavus(tavus_entry(**overrides)) is None


def test_anam_session_with_both_marks_is_owned() -> None:
    assert owned_anam(anam_entry()) == SID


@pytest.mark.parametrize(
    "overrides",
    [
        {"clientLabel": "imeld-conversation-sdk"},
        {"clientLabel": None},
        {"personaConfig": {"systemPrompt": "Another app's prompt"}},
        {"personaConfig": {}},
        {"personaConfig": None},
    ],
)
def test_anam_session_missing_a_mark_is_not_owned(overrides: dict[str, object]) -> None:
    assert owned_anam(anam_entry(**overrides)) is None


@given(st.dictionaries(st.text(max_size=20), st.text(max_size=60), max_size=6))
def test_arbitrary_provider_entries_without_marks_are_never_owned(
    entry: dict[str, str],
) -> None:
    assert owned_tavus(dict(entry)) is None
    assert owned_anam(dict(entry)) is None


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("2026-12-19T10:00:00.000000Z", datetime(2026, 12, 19, 10, tzinfo=UTC)),
        ("2026-12-19T10:00:00.000Z", datetime(2026, 12, 19, 10, tzinfo=UTC)),
        ("2026-12-19T10:00:00", None),
        ("not a time", None),
        (None, None),
    ],
)
def test_parse_time_requires_timezone(value: object, expected: datetime | None) -> None:
    assert parse_time(value) == expected


# --- Anam adapter -----------------------------------------------------------


def test_anam_token_body_stamps_client_label() -> None:
    from pathlib import Path

    from ixylor_persona.config import load_personas
    from ixylor_persona.models import Session

    persona = load_personas(Path(__file__).parent / "personas")[0]
    body = AnamAdapter("key", "llm").token_body(Session(SID, persona, "anam"), persona)
    assert body["clientLabel"] == CLIENT_LABEL


@pytest.mark.asyncio
async def test_anam_list_active_returns_only_owned_open_sessions() -> None:
    with respx.mock:
        respx.get(SESSIONS).mock(
            return_value=httpx.Response(
                200,
                json={
                    "data": [
                        anam_entry(),
                        anam_entry(id="a2", clientLabel="imeld-conversation-sdk"),
                        anam_entry(id="a3", endTime="2026-12-19T11:59:30.000Z"),
                    ],
                    "meta": {"next": None},
                },
            )
        )
        result = await AnamAdapter("key", "llm").list_active()
    assert result == [
        {
            "provider_session_id": "a1",
            "session_id": SID,
            "attempt_key": None,
            "created_at": NOW - timedelta(minutes=1),
        }
    ]


@pytest.mark.asyncio
async def test_anam_list_active_has_no_age_cutoff_for_active_sessions() -> None:
    # The listing asks only for active sessions, so an old one is still running: keep it.
    old = (NOW - timedelta(hours=3)).isoformat()
    with respx.mock:
        route = respx.get(SESSIONS).mock(
            side_effect=[
                httpx.Response(
                    200,
                    json={
                        "data": [anam_entry(), anam_entry(id="old", startTime=old)],
                        "meta": {"next": 2},
                    },
                ),
                httpx.Response(200, json={"data": [], "meta": {"next": None}}),
            ]
        )
        result = await AnamAdapter("key", "llm").list_active()
    assert [item["provider_session_id"] for item in result] == ["a1", "old"]
    assert route.call_count == 2


@pytest.mark.asyncio
async def test_anam_list_active_follows_next_page() -> None:
    with respx.mock:
        route = respx.get(SESSIONS).mock(
            side_effect=[
                httpx.Response(200, json={"data": [anam_entry()], "meta": {"next": 2}}),
                httpx.Response(200, json={"data": [anam_entry(id="a4")], "meta": {"next": None}}),
            ]
        )
        result = await AnamAdapter("key", "llm").list_active()
    assert [item["provider_session_id"] for item in result] == ["a1", "a4"]
    assert route.call_count == 2


@pytest.mark.asyncio
async def test_anam_list_active_is_bounded_by_max_pages() -> None:
    with respx.mock:
        route = respx.get(SESSIONS).mock(
            side_effect=[
                httpx.Response(200, json={"data": [anam_entry()], "meta": {"next": page + 1}})
                for page in range(1, 4)
            ]
        )
        with pytest.raises(ValueError, match="Incomplete Anam listing"):
            await AnamAdapter("key", "llm").list_active(max_pages=3)
    assert route.call_count == 3


@pytest.mark.asyncio
async def test_anam_list_active_handles_empty_and_malformed_pages() -> None:
    with respx.mock:
        respx.get(SESSIONS).mock(
            return_value=httpx.Response(
                200, json={"data": ["junk", anam_entry(id=7)], "meta": {"next": None}}
            )
        )
        assert await AnamAdapter("key", "llm").list_active() == []
    with respx.mock:
        respx.get(SESSIONS).mock(return_value=httpx.Response(200, json=[]))
        with pytest.raises(ValueError, match="Incomplete Anam listing"):
            await AnamAdapter("key", "llm").list_active()


@pytest.mark.asyncio
async def test_anam_account_active_count_reads_concurrency() -> None:
    with respx.mock:
        respx.get(f"{SESSIONS}/concurrency").mock(
            side_effect=[
                httpx.Response(200, json={"active": 4, "limit": 30}),
                httpx.Response(200, json={"active": "x"}),
            ]
        )
        adapter = AnamAdapter("key", "llm")
        assert await adapter.account_active_count() == 4
        assert await adapter.account_active_count() == 0


# --- Tavus adapter ----------------------------------------------------------


@pytest.mark.asyncio
async def test_tavus_list_active_returns_only_owned_conversations() -> None:
    with respx.mock:
        respx.get(CONVERSATIONS).mock(
            return_value=httpx.Response(
                200,
                json={
                    "data": [
                        tavus_entry(),
                        tavus_entry(conversation_id="c2", conversation_name="other-app"),
                        tavus_entry(conversation_id="c3", status="ended"),
                        "junk",
                    ],
                    "total_count": 4,
                },
            )
        )
        result = await TavusAdapter("k", "s", "c", "https://host").list_active()
    assert result == [
        {
            "provider_session_id": "c1",
            "session_id": SID,
            "attempt_key": None,
            "created_at": datetime(2026, 12, 19, 11, 59, tzinfo=UTC),
        }
    ]


@pytest.mark.asyncio
async def test_tavus_list_active_pages_by_total_count() -> None:
    with respx.mock:
        route = respx.get(CONVERSATIONS).mock(
            side_effect=[
                httpx.Response(200, json={"data": [tavus_entry()], "total_count": 2}),
                httpx.Response(
                    200, json={"data": [tavus_entry(conversation_id="c9")], "total_count": 2}
                ),
            ]
        )
        result = await TavusAdapter("k", "s", "c", "https://host").list_active()
    assert [item["provider_session_id"] for item in result] == ["c1", "c9"]
    assert route.call_count == 2
    assert route.calls[0].request.url.params["status"] == "active"


@pytest.mark.asyncio
async def test_tavus_list_active_is_bounded_by_max_pages() -> None:
    with respx.mock:
        route = respx.get(CONVERSATIONS).mock(
            return_value=httpx.Response(200, json={"data": [tavus_entry()], "total_count": 999})
        )
        with pytest.raises(ValueError, match="Incomplete Tavus listing"):
            await TavusAdapter("k", "s", "c", "https://host").list_active(max_pages=2)
    assert route.call_count == 2


# --- verify_owner: provider-confirmed ownership of one id --------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("body", "status", "expected"),
    [
        (anam_entry(), 200, True),
        (anam_entry(clientLabel="imeld-conversation-sdk"), 200, False),
        (
            anam_entry(personaConfig={"systemPrompt": MARKED.replace("a" * 26, "b" * 26)}),
            200,
            False,
        ),
        ([], 200, False),
    ],
)
async def test_anam_verify_owner_requires_both_marks_for_this_session(
    body: object, status: int, expected: bool
) -> None:
    with respx.mock:
        respx.get(f"{SESSIONS}/a1").mock(return_value=httpx.Response(status, json=body))
        assert await AnamAdapter("key", "llm").verify_owner("a1", SID) is expected


@pytest.mark.asyncio
async def test_anam_verify_owner_raises_on_provider_error_so_caller_retries() -> None:
    with respx.mock:
        respx.get(f"{SESSIONS}/a1").mock(return_value=httpx.Response(503))
        with pytest.raises(httpx.HTTPStatusError):
            await AnamAdapter("key", "llm").verify_owner("a1", SID)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("body", "status", "expected"),
    [
        (tavus_entry(), 200, True),
        (tavus_entry(conversation_name="other-app"), 200, False),
        ({}, 404, False),
    ],
)
async def test_tavus_verify_owner_requires_both_marks_for_this_session(
    body: object, status: int, expected: bool
) -> None:
    with respx.mock:
        respx.get(f"{CONVERSATIONS}/c1").mock(return_value=httpx.Response(status, json=body))
        result = await TavusAdapter("k", "s", "c", "https://host").verify_owner("c1", SID)
    assert result is expected


# --- live findings 2026-12-19 ---------------------------------------------------


@pytest.mark.asyncio
async def test_anam_verify_owner_treats_404_as_not_visible_yet_so_caller_retries() -> None:
    """Live: Anam's GET for a just-created session 404s; that is not proof it is foreign."""
    with respx.mock:
        respx.get(f"{SESSIONS}/a1").mock(return_value=httpx.Response(404))
        with pytest.raises(httpx.HTTPStatusError):
            await AnamAdapter("key", "llm").verify_owner("a1", SID)


def test_tavus_name_with_space_instead_of_underscore_is_still_owned() -> None:
    """Live: Tavus stores conversation_name 'ps_abc' as 'ps abc'."""
    assert owned_tavus(tavus_entry(conversation_name=SID.replace("_", " "))) == SID


def test_tavus_name_normalization_still_requires_the_matching_marker() -> None:
    other = "ps " + "b" * 26
    assert owned_tavus(tavus_entry(conversation_name=other)) is None
