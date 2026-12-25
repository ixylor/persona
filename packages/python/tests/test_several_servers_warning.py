"""Several servers without a shared store are noticed and named, and nothing else is."""

from __future__ import annotations

import logging
import re
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any

import pytest
from _asgi import asgi_client
from _several import PERSONA, SECRET, echo
from fastapi import FastAPI

from ixylor_persona import InMemoryStore, PersonaServer
from ixylor_persona._several import SessionIds, configured_workers
from ixylor_persona.marker import make_marker
from ixylor_persona.models import utcnow
from ixylor_persona.testing import FakeProviderAdapter

EVENT = "cluster.no_shared_store"


class Clock:
    def __init__(self) -> None:
        self.now = utcnow()

    def __call__(self) -> datetime:
        return self.now

    def move(self, **by: float) -> None:
        self.now += timedelta(**by)


def new_server(clock: Clock, **options: Any) -> PersonaServer:
    settings: dict[str, Any] = {
        "personas": [PERSONA],
        "brain": echo,
        "public_base_url": "https://host",
        "brain_secret": SECRET,
        "adapters": {n: FakeProviderAdapter(n) for n in ("anam", "tavus")},  # type: ignore[arg-type]
        "clock": clock,
        **options,
    }
    return PersonaServer(**settings)


def app_of(server: PersonaServer) -> FastAPI:
    app = FastAPI(lifespan=server.lifespan)
    app.include_router(server.router, prefix="/persona")
    return app


@pytest.fixture
def warnings(caplog: pytest.LogCaptureFixture) -> Callable[[], list[logging.LogRecord]]:
    return lambda: [r for r in caplog.records if getattr(r, "event", "") == EVENT]


def test_ids_keep_their_form_and_differ() -> None:
    ids = SessionIds("secret", utcnow)
    made = {ids.new() for _ in range(2000)}
    assert len(made) == 2000
    assert all(re.fullmatch(r"ps_[a-f0-9]{26}", sid) for sid in made)
    assert not any(ids.from_other_server(sid) for sid in made)


def test_only_a_running_server_of_the_same_deployment_is_another_one() -> None:
    clock = Clock()
    before = SessionIds("secret", clock).new()
    clock.move(seconds=30)
    here = SessionIds("secret", clock)
    clock.move(seconds=30)
    there = SessionIds("secret", clock).new()
    assert here.from_other_server(there)
    assert not here.from_other_server(before)  # a call from before a restart
    assert not here.from_other_server(SessionIds("other secret", clock).new())
    changed = there[:-1] + ("0" if there[-1] != "0" else "1")
    assert not here.from_other_server(changed)
    assert not here.from_other_server("ps_" + "f" * 26)


@pytest.mark.parametrize("way", ["heartbeat", "brain", "listing"])
async def test_a_call_of_another_server_causes_the_warning(way: str, warnings: Any) -> None:
    clock = Clock()
    one, two = new_server(clock), new_server(clock)
    async with asgi_client(app_of(one)) as first, asgi_client(app_of(two)) as second:
        clock.move(seconds=10)
        assert warnings() == []
        grant = (await first.post("/persona/sessions", json={"persona": "coach"})).json()
        sid = grant["session_id"]
        if way == "heartbeat":
            path = f"/persona/sessions/{sid}/heartbeat"
            auth = {"Authorization": f"Bearer {grant['client_token']}"}
            assert (await first.post(path, headers=auth)).status_code == 200
            assert warnings() == []
            assert (await second.post(path, headers=auth)).status_code == 404
        elif way == "brain":
            body = {
                "messages": [
                    {"role": "system", "content": make_marker(sid, "a" * 12)},
                    {"role": "user", "content": "Hi"},
                ]
            }
            await second.post(
                "/persona/brain/v1/chat/completions",
                headers={"Authorization": f"Bearer {SECRET}"},
                json=body,
            )
        else:
            two._adapters["anam"] = one._adapters["anam"]  # one provider account
            await two._sweep_orphans()
        (record,) = warnings()
        assert record.levelno == logging.WARNING
        assert "RedisStore" in record.getMessage() and "money" in record.getMessage()


async def test_a_store_that_only_shares_records_is_not_enough(warnings: Any) -> None:
    clock = Clock()
    store = InMemoryStore()
    one, two = new_server(clock, store=store), new_server(clock, store=store)
    async with asgi_client(app_of(one)) as first, asgi_client(app_of(two)) as second:
        clock.move(seconds=10)
        grant = (await first.post("/persona/sessions", json={"persona": "coach"})).json()
        path = f"/persona/sessions/{grant['session_id']}/heartbeat"
        auth = {"Authorization": f"Bearer {grant['client_token']}"}
        assert (await second.post(path, headers=auth)).status_code == 200
        assert len(warnings()) == 1


async def test_the_warning_comes_again_only_while_it_is_true(warnings: Any) -> None:
    clock = Clock()
    here = new_server(clock)
    async with asgi_client(app_of(here)) as client:
        clock.move(seconds=10)
        foreign = SessionIds(SECRET, clock).new()
        for minutes, expected in ((0, 1), (5, 1), (6, 2)):
            clock.move(minutes=minutes)
            await client.post(f"/persona/sessions/{foreign}/heartbeat")
            assert len(warnings()) == expected


async def test_workers_forked_from_one_process_are_several_servers(warnings: Any) -> None:
    """``gunicorn --preload`` sets the server up once, and every worker begins with a copy."""
    clock = Clock()
    one, two = new_server(clock), new_server(clock)
    for name in ("_server", "_started"):
        setattr(two._ids, name, getattr(one._ids, name))
    async with asgi_client(app_of(one)), asgi_client(app_of(two)) as second:
        clock.move(seconds=10)
        await second.post(f"/persona/sessions/{one._ids.new()}/heartbeat")
        assert len(warnings()) == 1


async def test_strangers_cannot_cause_the_warning(warnings: Any) -> None:
    clock = Clock()
    async with asgi_client(app_of(new_server(clock))) as client:
        clock.move(seconds=10)
        for sid in ("ps_" + "f" * 26, SessionIds("guess", clock).new(), "nonsense"):
            await client.post(f"/persona/sessions/{sid}/heartbeat")
    assert warnings() == []


@pytest.mark.parametrize(
    ("argv", "environ", "workers"),
    [
        (["uvicorn", "app:app"], {}, 1),
        (["uvicorn", "app:app", "--workers", "4"], {}, 4),
        (["uvicorn", "app:app", "--workers=3"], {}, 3),
        (["uvicorn", "app:app", "--workers", "1"], {"WEB_CONCURRENCY": "4"}, 1),
        (["uvicorn", "app:app"], {"WEB_CONCURRENCY": "4"}, 4),
        (["uvicorn", "app:app"], {"UVICORN_WORKERS": "2", "WEB_CONCURRENCY": "4"}, 2),
        (["uvicorn"], {"WEB_CONCURRENCY": "auto"}, 1),
        (["/bin/gunicorn", "app:app", "-w", "2"], {}, 2),
        (["/bin/gunicorn", "app:app", "-w4"], {}, 4),
        (["pytest", "-w", "2"], {}, 1),
        ([], {}, 1),
    ],
)
def test_worker_settings_are_read(argv: list[str], environ: dict[str, str], workers: int) -> None:
    assert configured_workers(argv, environ) == workers
