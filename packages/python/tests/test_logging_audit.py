"""Structured lifecycle logging and secret redaction."""

from __future__ import annotations

import logging

import pytest
from test_server import brain_body, client, create, fixture


@pytest.mark.asyncio
async def test_full_lifecycle_logs_required_events_without_secrets(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, _, _, _, _, _ = fixture()
    with caplog.at_level(logging.DEBUG, logger="ixylor_persona"):
        async with client(app) as c:
            sid = (await create(c))["session_id"]
            await c.post(
                f"/persona/sessions/{sid}/provider-session",
                json={"provider": "anam", "provider_session_id": "a1"},
            )
            await c.post(
                "/persona/brain/chat/completions",
                json=brain_body(sid),
                headers={"Authorization": "Bearer secret"},
            )
            await c.post(
                f"/persona/sessions/{sid}/failover",
                json={"from_provider": "anam", "reason": "stall"},
            )
            await c.post(f"/persona/sessions/{sid}/end")
    names = [getattr(record, "event", None) for record in caplog.records]
    for name in (
        "session.created",
        "provider.start.requested",
        "provider.start.ok",
        "provider.stop.requested",
        "provider.stop.ok",
        "failover.triggered",
        "failover.completed",
        "session.ended",
        "brain.turn.started",
        "brain.turn.completed",
    ):
        assert name in names
    rendered = "\n".join(record.getMessage() for record in caplog.records)
    for secret in ("secret", "token", "mt", "callback"):
        assert secret not in rendered


@pytest.mark.asyncio
async def test_every_started_provider_has_stop_or_warning(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, _, anam, tavus, _, _ = fixture()
    anam_id = "3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19"
    with caplog.at_level(logging.DEBUG, logger="ixylor_persona"):
        async with client(app) as c:
            sid = (await create(c))["session_id"]
            await c.post(
                f"/persona/sessions/{sid}/provider-session",
                json={"provider": "anam", "provider_session_id": anam_id},
            )
            await c.post(
                f"/persona/sessions/{sid}/failover",
                json={"from_provider": "anam", "reason": "stall"},
            )
            await c.post(f"/persona/sessions/{sid}/end")
    starts = [r for r in caplog.records if getattr(r, "event", None) == "provider.start.ok"]
    stops = [r for r in caplog.records if getattr(r, "event", None) == "provider.stop.ok"]
    assert [s.provider for s in starts] == ["anam", "tavus"]
    # Every start is paired with a confirmed stop of the same provider for the same
    # session; an unrelated warning never satisfies the audit.
    for start in starts:
        assert any(
            stop.session_id == start.session_id and stop.provider == start.provider
            for stop in stops
        )
    assert anam.stopped == [anam_id] and tavus.stopped == ["c1"]


@pytest.mark.asyncio
async def test_json_logging_helper_formats_structured_record(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, _, _, _, _, _ = fixture()
    from ixylor_persona._logging import _install_json_handler

    handler = _install_json_handler()
    try:
        with caplog.at_level(logging.INFO, logger="ixylor_persona"):
            async with client(app) as c:
                await create(c)
        output = "\n".join(
            handler.format(record)
            for record in caplog.records
            if getattr(record, "event", None) == "session.created"
        )
        assert '"event": "session.created"' in output
    finally:
        logging.getLogger("ixylor_persona").removeHandler(handler)
        handler.close()
