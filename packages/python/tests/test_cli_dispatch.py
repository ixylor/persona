"""Command dispatch and no-key CLI behavior."""

from __future__ import annotations

import os
from pathlib import Path

import httpx
import pytest
import respx
from test_server import FIXTURES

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


@pytest.mark.parametrize("args", [["status"], ["list"], ["kill-all", "--yes"]])
def test_session_commands_without_keys_exit_two(
    args: list[str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("ANAM_API_KEY", raising=False)
    monkeypatch.delenv("TAVUS_API_KEY", raising=False)
    with pytest.raises(SystemExit) as exited:
        cli.main(args)
    assert exited.value.code == 2
    captured = capsys.readouterr()
    assert "Anam: skipped (ANAM_API_KEY not set)" in captured.out
    assert "Tavus: skipped (TAVUS_API_KEY not set)" in captured.out
    assert "No provider API keys" in captured.out + captured.err
    assert "SDK sessions open" not in captured.out and "Ours -" not in captured.out


@pytest.mark.parametrize("args", [["status"], ["list"], ["kill-all", "--yes"]])
def test_session_commands_report_a_missing_provider_and_query_the_other(
    args: list[str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("ANAM_API_KEY", raising=False)
    monkeypatch.setenv("TAVUS_API_KEY", "tavus")
    with respx.mock:
        listing = respx.get("https://tavusapi.com/v2/conversations").respond(
            200, json={"data": [], "total_count": 0}
        )
        if args == ["status"]:
            cli.main(args)
        else:
            with pytest.raises(SystemExit) as exited:
                cli.main(args)
            assert exited.value.code == 0
    assert listing.call_count == 1
    assert "Anam: skipped (ANAM_API_KEY not set)" in capsys.readouterr().out


@pytest.mark.parametrize("placement", ["default", "before", "after"])
def test_cli_loads_env_file_without_overriding_existing_variables(
    placement: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    target = tmp_path / (".env" if placement == "default" else "custom.env")
    target.write_text(
        "# comment\nANAM_API_KEY = 'value#inside' # comment\nTAVUS_API_KEY=from-file\n"
        'PERSONA_BRAIN_SECRET="two words"\nPERSONA_PUBLIC_BASE_URL=https://host # comment\n',
        encoding="utf-8",
    )
    for key in ("ANAM_API_KEY", "PERSONA_BRAIN_SECRET", "PERSONA_PUBLIC_BASE_URL"):
        monkeypatch.setenv(key, "")
        del os.environ[key]
    monkeypatch.setenv("TAVUS_API_KEY", "existing")

    async def check_env() -> int:
        assert os.environ["ANAM_API_KEY"] == "value#inside"
        assert os.environ["TAVUS_API_KEY"] == "existing"
        assert os.environ["PERSONA_BRAIN_SECRET"] == "two words"
        assert os.environ["PERSONA_PUBLIC_BASE_URL"] == "https://host"
        return 0

    monkeypatch.setattr(cli, "status", check_env)
    argv = ["status"]
    if placement == "before":
        argv = ["--env-file", str(target), *argv]
    elif placement == "after":
        argv += ["--env-file", str(target)]
    cli.main(argv)


def test_cli_reports_missing_explicit_env_file(tmp_path: Path) -> None:
    with pytest.raises(SystemExit) as exited:
        cli.main(["--env-file", str(tmp_path / "missing.env"), "status"])
    assert exited.value.code == 2


def test_live_setup_reports_missing_keys_before_any_provider_call(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("ANAM_API_KEY", "available")
    monkeypatch.delenv("TAVUS_API_KEY", raising=False)
    monkeypatch.delenv("PERSONA_BRAIN_SECRET", raising=False)
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kwargs: pytest.fail("opened provider client")
    )
    with pytest.raises(SystemExit) as exited:
        cli.main(["setup", "--personas", str(FIXTURES), "--public-base-url", "https://host"])
    assert "TAVUS_API_KEY" in str(exited.value)
    assert "PERSONA_BRAIN_SECRET" in str(exited.value)
