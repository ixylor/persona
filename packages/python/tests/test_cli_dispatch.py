"""Command dispatch and no-key CLI behavior."""

from __future__ import annotations

from pathlib import Path

import pytest

from ixylor_persona import cli


def test_export_contracts_command_writes_schemas(tmp_path: Path) -> None:
    cli.main(["export-contracts", str(tmp_path)])
    assert (tmp_path / "session-grant.json").exists()


def test_setup_command_dispatches(monkeypatch: pytest.MonkeyPatch) -> None:
    called: list[bool] = []

    async def fake_setup(args: object) -> None:
        called.append(True)

    monkeypatch.setattr(cli, "setup", fake_setup)
    cli.main(["setup", "--personas", "p", "--public-base-url", "https://host", "--dry-run"])
    assert called == [True]


def test_status_command_dispatches(monkeypatch: pytest.MonkeyPatch) -> None:
    called: list[bool] = []

    async def fake_status() -> int:
        called.append(True)
        return 0

    monkeypatch.setattr(cli, "status", fake_status)
    cli.main(["status"])
    assert called == [True]


def test_kill_all_without_yes_exits_one(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_kill(yes: bool) -> int:
        return 0 if yes else 1

    monkeypatch.setattr(cli, "kill_all", fake_kill)
    with pytest.raises(SystemExit) as exited:
        cli.main(["kill-all"])
    assert exited.value.code == 1


@pytest.mark.parametrize(
    ("command", "description"),
    [
        ("list", "List this SDK's open sessions"),
        ("kill-all", "End this SDK's open sessions (asks first; --yes to skip)"),
    ],
)
def test_session_management_command_help(
    command: str, description: str, capsys: pytest.CaptureFixture[str]
) -> None:
    with pytest.raises(SystemExit) as exited:
        cli.main([command, "--help"])
    assert exited.value.code == 0
    assert description in capsys.readouterr().out


@pytest.mark.asyncio
async def test_status_without_keys_reports_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ANAM_API_KEY", raising=False)
    monkeypatch.delenv("TAVUS_API_KEY", raising=False)
    assert await cli.status() == 0


@pytest.mark.asyncio
async def test_kill_all_without_keys_is_safe(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ANAM_API_KEY", raising=False)
    monkeypatch.delenv("TAVUS_API_KEY", raising=False)
    assert await cli.kill_all(True) == 0
