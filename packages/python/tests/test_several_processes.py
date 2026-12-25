"""Real server processes on a real Redis, with every request sent to the next one."""

from __future__ import annotations

import itertools
import os
import socket
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
from _several import REAL_REDIS, SECRET, spoken

from ixylor_persona.marker import make_marker

HERE = Path(__file__).parent


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


class Process:
    def __init__(self, log: Path, name: str, redis: str | None, *options: str) -> None:
        self.port = free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        self._log = log
        environ = {**os.environ, "SEVERAL_NAME": name, "PYTHONPATH": str(HERE)}
        environ.pop("SEVERAL_REDIS", None)
        if redis is not None:
            environ["SEVERAL_REDIS"] = redis
        with log.open("wb") as output:
            self.process = subprocess.Popen(
                [sys.executable, "-m", "uvicorn", "_several_app:app", "--port", str(self.port)]
                + list(options),
                cwd=HERE,
                env=environ,
                stdout=output,
                stderr=output,
            )

    def wait(self) -> None:
        for _ in range(200):
            try:
                self.pid = httpx.get(self.url + "/pid", timeout=1).json()
                return
            except httpx.HTTPError:
                assert self.process.poll() is None, self.log
                time.sleep(0.1)
        raise AssertionError(self.log)

    @property
    def log(self) -> str:
        return self._log.read_text(errors="replace")

    def kill(self) -> None:
        self.process.kill()
        self.process.wait(10)


@pytest.fixture
def servers(tmp_path: Path) -> Iterator[list[Process]]:
    if not REAL_REDIS:
        pytest.skip("no real Redis")
    name = f"test-{uuid4().hex}"
    started = [Process(tmp_path / f"{i}.log", name, REAL_REDIS) for i in range(3)]
    try:
        for server in started:
            server.wait()
        yield started
    finally:
        for server in started:
            server.kill()


def brain_request(grant: dict[str, Any], key: str, text: str) -> dict[str, Any]:
    marker = make_marker(grant["session_id"], key)
    return {
        "headers": {"Authorization": f"Bearer {SECRET}"},
        "json": {
            "stream": True,
            "messages": [
                {"role": "system", "content": marker},
                {"role": "user", "content": text},
            ],
        },
        "timeout": 30,
    }


BRAIN = "/persona/brain/v1/chat/completions"


def start(server: Process) -> tuple[dict[str, Any], dict[str, str], str]:
    grant = httpx.post(server.url + "/persona/sessions", json={"persona": "coach"}).json()
    # The fake provider puts the attempt key at the end of its id, as a real one has it in a marker.
    key = grant["credentials"]["session_token"].rsplit("-", 1)[1]
    return grant, {"Authorization": f"Bearer {grant['client_token']}"}, key


def test_a_call_survives_requests_to_every_server_and_the_death_of_one(
    servers: list[Process],
) -> None:
    grant, auth, key = start(servers[0])
    path = f"/persona/sessions/{grant['session_id']}"
    for index, server in enumerate(itertools.islice(itertools.cycle(servers), 9)):
        beat = httpx.post(f"{server.url}{path}/heartbeat", headers=auth, json={"quiet_seconds": 0})
        assert beat.status_code == 200, beat.text
        reply = spoken(httpx.post(server.url + BRAIN, **brain_request(grant, key, f"turn {index}")))
        assert reply == f"{servers[0].pid}|turn {index} 0 "

    # A new question on another server cuts a long reply off at once.
    with httpx.stream("POST", servers[1].url + BRAIN, **brain_request(grant, key, "long")) as long:
        lines = long.iter_lines()
        assert any("long 2" in line for line in lines)
        began = time.monotonic()
        assert "next 0" in spoken(
            httpx.post(servers[2].url + BRAIN, **brain_request(grant, key, "next"))
        )
        assert not any("long 39" in line for line in lines)
        assert time.monotonic() - began < 2

    # The owner dies in the middle of a reply that another server passes on.
    with httpx.stream("POST", servers[1].url + BRAIN, **brain_request(grant, key, "long")) as long:
        lines = long.iter_lines()
        assert any("long 2" in line for line in lines)
        servers[0].kill()
        began = time.monotonic()
        assert not any("long 39" in line for line in lines)
        assert time.monotonic() - began < 10
    began = time.monotonic()
    beat = httpx.post(
        f"{servers[2].url}{path}/heartbeat", headers=auth, json={"quiet_seconds": 0}, timeout=25
    )
    assert beat.status_code == 200, beat.text
    assert time.monotonic() - began < 15
    reply = spoken(httpx.post(servers[1].url + BRAIN, **brain_request(grant, key, "again")))
    assert reply == f"{servers[2].pid}|again 0 "
    end = httpx.post(f"{servers[1].url}{path}/end", headers=auth)
    assert end.json() == {"ok": True, "stop": "confirmed"}
    assert not any("Traceback" in server.log for server in servers)


def test_the_limit_holds_for_real_processes(servers: list[Process]) -> None:
    from concurrent.futures import ThreadPoolExecutor

    def one(index: int) -> int:
        url = servers[index % 3].url + "/persona/sessions"
        return httpx.post(url, json={"persona": "coach"}, timeout=20).status_code

    with ThreadPoolExecutor(12) as pool:
        codes = sorted(pool.map(one, range(24)))
    assert codes == [200] * 5 + [429] * 19


def test_worker_processes_without_redis_are_warned_about_at_start(tmp_path: Path) -> None:
    server = Process(tmp_path / "workers.log", "none", None, "--workers", "2")
    try:
        server.wait()
        assert "SEVERAL SERVERS WITHOUT A SHARED STORE" in server.log
        assert "2 worker processes" in server.log
    finally:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/PID", str(server.process.pid), "/T", "/F"],
                capture_output=True,
                check=False,
            )
        else:
            server.process.terminate()
        server.process.wait(10)
