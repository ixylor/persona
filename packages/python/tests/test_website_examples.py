"""Run the server examples published on the documentation site."""

import asyncio
import sqlite3
import sys
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import httpx
import pytest
from _asgi import asgi_client
from fastapi import Header
from test_server import brain_body

from ixylor_persona import BrainContext, PersonaServer
from ixylor_persona.testing import FakeProviderAdapter

DOCS = Path(__file__).parents[3] / "website" / "app" / "docs"
BRAIN = "/persona/brain/chat/completions"
BRAIN_AUTH = {"Authorization": "Bearer secret"}


def example(page: str) -> str:
    """Return the ``app.py`` example of a docs page."""
    content = (DOCS / page / "page.mdx").read_text(encoding="utf-8")
    return content.split('```python title="app.py · backend"\n', 1)[1].split("\n```", 1)[0]


async def require_user(x_user: str = Header()) -> str:
    """Stand in for the application's own authentication."""
    return x_user


@pytest.fixture
def prompts() -> list[str]:
    """Prompts the example's brain received, one per turn."""
    return []


@pytest.fixture
def speaking() -> asyncio.Event:
    """Set once the answer to "first" is part way through."""
    return asyncio.Event()


@pytest.fixture
def environment(
    prompts: list[str],
    speaking: asyncio.Event,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Give the examples their environment, ``myapp`` modules and offline providers."""
    for key, value in {
        "ANAM_API_KEY": "anam-key",
        "ANAM_LLM_ID": "llm",
        "PERSONA_BRAIN_SECRET": "secret",
        "PERSONA_DEMO_ACCESS_KEY": "demo-key",
        "PERSONA_PUBLIC_BASE_URL": "https://host",
    }.items():
        monkeypatch.setenv(key, value)
    for key in (
        "PERSONA_BRAIN_MODE",
        "PERSONA_BRAIN_ORDER",
        "PERSONA_PROVIDER_ORDER",
        "TAVUS_API_KEY",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(tmp_path)

    async def brain(ctx: BrainContext) -> AsyncIterator[str]:
        prompts.append(ctx.persona.prompt)
        if ctx.messages[-1]["content"] == "first":
            yield "Half"
            speaking.set()
            await asyncio.Event().wait()
        yield f"Reply to {ctx.messages[-1]['content']}"

    package, auth, brains = (ModuleType(n) for n in ("myapp", "myapp.auth", "myapp.brains"))
    vars(auth)["require_user"] = require_user
    vars(brains)["brain"] = brain
    for module in (package, auth, brains):
        monkeypatch.setitem(sys.modules, module.__name__, module)
    original = PersonaServer.from_env

    def from_env(**kwargs: Any) -> PersonaServer:
        return original(**kwargs, adapters={"anam": FakeProviderAdapter("anam")})

    monkeypatch.setattr(PersonaServer, "from_env", from_env)


def load(page: str) -> dict[str, Any]:
    """Execute a docs example and return its namespace."""
    namespace: dict[str, Any] = {"__name__": "website_example"}
    exec(compile(example(page), page, "exec"), namespace)  # noqa: S102 - own docs
    return namespace


@pytest.fixture
def saving(environment: None) -> Iterator[dict[str, Any]]:
    """The conversation example, with its database closed afterwards."""
    namespace = load("saving-conversations")
    yield namespace
    db = namespace["db"]
    assert isinstance(db, sqlite3.Connection)
    db.close()


async def start(http: httpx.AsyncClient, user: str) -> dict[str, Any]:
    response = await http.post("/api/avatar/start", json={}, headers={"X-User": user})
    assert response.status_code == 200, response.text
    grant: dict[str, Any] = response.json()
    return grant


async def say(http: httpx.AsyncClient, sid: str, text: str) -> None:
    response = await http.post(BRAIN, json=brain_body(sid, text), headers=BRAIN_AUTH)
    assert response.status_code == 200, response.text


async def end(http: httpx.AsyncClient, grant: dict[str, Any]) -> None:
    response = await http.post(
        f"/persona/sessions/{grant['session_id']}/end",
        headers={"Authorization": f"Bearer {grant['client_token']}"},
    )
    assert response.status_code == 200, response.text


@pytest.mark.usefixtures("environment")
async def test_quick_start_applies_user_limit_and_input_mode() -> None:
    namespace = load("quick-start")
    server = namespace["server"]
    headers = {"X-Demo-Access-Key": "demo-key"}
    async with asgi_client(namespace["app"]) as http:
        first = await http.post(
            "/api/avatar/start", json={"input_mode": "push_to_talk"}, headers=headers
        )
        second = await http.post("/api/avatar/start", json={}, headers=headers)
        assert first.status_code == 200, first.text
        session = await server.store.get(first.json()["session_id"])
        assert session.input_mode == "push_to_talk"
        assert second.status_code == 429
        assert second.json()["detail"]["error"] == "user_session_limit"


async def test_saved_turns_reach_the_next_call_of_the_same_user_only(
    saving: dict[str, Any], prompts: list[str]
) -> None:
    server = saving["server"]
    async with asgi_client(saving["app"]) as http:
        earlier = await start(http, "ada")
        await say(http, earlier["session_id"], "My goal is a marathon")
        await server._hooks.idle()
        await end(http, earlier)

        for user in ("ada", "bob"):
            grant = await start(http, user)
            await say(http, grant["session_id"], "Hello again")

    earlier_turns = (
        "Earlier conversation with this user, oldest first:\n"
        "User: My goal is a marathon\nYou: Reply to My goal is a marathon"
    )
    assert prompts == [
        saving["PROMPT"],
        f"{saving['PROMPT']}\n\n{earlier_turns}",
        saving["PROMPT"],
    ]


async def test_saved_history_is_limited_to_the_newest_turns(saving: dict[str, Any]) -> None:
    server = saving["server"]
    saving["MAX_TURNS"] = 2
    async with asgi_client(saving["app"]) as http:
        grant = await start(http, "ada")
        for text in ("one", "two"):
            await say(http, grant["session_id"], text)
            await server._hooks.idle()

    assert saving["prompt_for"]("ada").endswith("oldest first:\nUser: two\nYou: Reply to two")


async def test_cut_off_answer_stays_in_the_store(
    saving: dict[str, Any], speaking: asyncio.Event
) -> None:
    server = saving["server"]
    async with asgi_client(saving["app"]) as http:
        grant = await start(http, "ada")
        sid = grant["session_id"]
        interrupted = asyncio.create_task(say(http, sid, "first"))
        await speaking.wait()
        await say(http, sid, "second")
        await interrupted
        await server._hooks.idle()
        await end(http, grant)
        session = await server.store.get(sid)

    saved = saving["db"].execute("SELECT role, text FROM turns ORDER BY at").fetchall()
    assert saved == [("user", "first"), ("user", "second"), ("assistant", "Reply to second")]
    assert [(t.text, t.interrupted) for t in session.history if t.source == "brain"] == [
        ("first", False),
        ("Half", True),
        ("second", False),
        ("Reply to second", False),
    ]


def test_local_mode_test_example_passes(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in ("ANAM_API_KEY", "TAVUS_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    app = ModuleType("app")
    monkeypatch.setitem(sys.modules, "app", app)
    exec(example("local-mode"), app.__dict__)  # noqa: S102 - our own docs example
    page = (DOCS / "local-mode" / "page.mdx").read_text(encoding="utf-8")
    code = page.split('```python title="test_app.py · backend"\n', 1)[1].split("\n```", 1)[0]
    module: dict[str, Any] = {}
    exec(code, module)  # noqa: S102 - our own docs example
    module["test_the_avatar_answers"]()
