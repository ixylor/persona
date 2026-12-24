"""First-run checks for deployment setup and provider configuration."""

import argparse
import socket
from pathlib import Path

import httpx
import httpx2
import openai
import pytest
import respx
from _asgi import asgi_client
from test_brain_cli import ANAM_LLMS, TAVUS_PALS, mock_owned_resources
from test_server import FIXTURES, fixture

from ixylor_persona import PersonaServer, cli
from ixylor_persona.cli import setup

HEALTH = "https://host/persona/health"
BRAIN = "https://host/persona/brain/v1/chat/completions"


@pytest.mark.parametrize("provider", ["Anam", "Tavus"])
@pytest.mark.parametrize("replace", [True, False])
@respx.mock
async def test_registration_error_names_resource_and_masks_body(
    provider: str,
    replace: bool,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "anam-key")
    monkeypatch.setenv("TAVUS_API_KEY", "tavus-key")
    monkeypatch.setenv("PERSONA_BRAIN_SECRET", "brain-secret")
    monkeypatch.setenv("PERSONA_TAVUS_CALLBACK_SECRET", "abc/def+g=")
    monkeypatch.setenv("TAVUS_PAL_ID", "deployment-old" if replace else "")
    monkeypatch.setenv("ANAM_LLM_ID", "llm-old" if replace else "")
    args = argparse.Namespace(
        personas=FIXTURES,
        public_base_url="https://host",
        prefix="/persona",
        dry_run=False,
        replace=replace,
    )
    respx.get(HEALTH).respond(json={"ok": True})
    if replace:
        mock_owned_resources()
    anam = respx.put(f"{ANAM_LLMS}/llm-old") if replace else respx.post(ANAM_LLMS)
    tavus = respx.patch(f"{TAVUS_PALS}/p1") if replace else respx.post(TAVUS_PALS)
    if provider == "Tavus":
        anam.respond(200, json={"id": "llm"})
    failing = anam if provider == "Anam" else tavus
    failing.respond(
        400,
        content=(
            r'{"error":"Invalid model brain-secret anam-key tavus-key ","data":{"apiKey":"unknown-private-credential","wrapped":"abc\/def+g="},"padding":"'
            + "x" * 1200
            + '"}'
        ).encode(),
    )

    with pytest.raises(httpx.HTTPStatusError):
        await setup(args, resolve_host=_resolve_host)

    output = capsys.readouterr().err
    assert provider in output and "HTTP 400" in output and "Invalid model" in output
    assert ("update" if replace else "create") in output
    if replace:
        assert ("llm-old" if provider == "Anam" else "p1") in output
    assert all(secret not in output for secret in ("brain-secret", "anam-key", "tavus-key"))
    assert "unknown-private-credential" not in output and "abc" not in output
    assert len(output) < 1150


async def _resolve_host(host: str, port: int) -> None:
    assert (host, port) == ("host", 443)


async def test_health_endpoint_is_public_and_has_fixed_response() -> None:
    app, *_ = fixture()
    async with asgi_client(app) as client:
        response = await client.get("/persona/health")
    assert response.status_code == 200
    assert response.json() == {"ok": True}


def test_azure_reports_documented_missing_api_version(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PERSONA_BRAIN_ORDER", "azure")
    monkeypatch.setenv("AZURE_OPENAI_ENDPOINT", "https://example.invalid")
    monkeypatch.setenv("AZURE_OPENAI_DEPLOYMENT", "deployment")
    monkeypatch.setenv("AZURE_OPENAI_API_KEY", "key")
    monkeypatch.setenv("AZURE_OPENAI_VERSION", "legacy")
    monkeypatch.delenv("AZURE_OPENAI_API_VERSION", raising=False)
    with pytest.raises(ValueError, match="AZURE_OPENAI_API_VERSION"):
        PersonaServer.from_env(public_base_url="https://example.invalid", brain_secret="secret")


@pytest.fixture
def deployment_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PERSONA_BRAIN_ORDER", raising=False)
    for key, value in {
        "PERSONA_PROVIDER_ORDER": "anam",
        "PERSONA_PUBLIC_BASE_URL": "https://host",
        "PERSONA_BRAIN_SECRET": "brain-secret",
        "ANAM_API_KEY": "anam-key",
        "ANAM_LLM_ID": "",
        "TAVUS_API_KEY": "",
        "TAVUS_PAL_ID": "",
    }.items():
        monkeypatch.setenv(key, value)


@pytest.mark.usefixtures("deployment_env")
@respx.mock
async def test_setup_without_persona_files_registers_one_resource_per_provider(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PERSONA_PROVIDER_ORDER", "anam,tavus")
    monkeypatch.setenv("TAVUS_API_KEY", "tavus-key")
    monkeypatch.setenv("TAVUS_DEFAULT_FACE_ID", "deployment-face")
    respx.get(HEALTH).respond(json={"ok": True})
    anam = respx.post(ANAM_LLMS).respond(json={"id": "deployment-llm"})
    tavus = respx.post(TAVUS_PALS).respond(json={"pal_id": "deployment-pal"})
    args = argparse.Namespace(
        personas=None,
        public_base_url="https://host",
        prefix="/persona",
        dry_run=False,
    )

    await setup(args, resolve_host=_resolve_host)

    assert anam.call_count == tavus.call_count == 1
    assert b'"default_face_id":"deployment-face"' in tavus.calls.last.request.content
    assert capsys.readouterr().out.splitlines() == [
        "ANAM_LLM_ID=deployment-llm",
        "TAVUS_PAL_ID=deployment-pal",
    ]


@pytest.mark.usefixtures("deployment_env")
@pytest.mark.parametrize("ready", [True, False])
@respx.mock
async def test_setup_waits_for_dns_and_health_before_registering(ready: bool) -> None:
    elapsed = 0.0
    waits: list[float] = []
    dns_attempts = 0

    async def sleep(delay: float) -> None:
        nonlocal elapsed
        waits.append(delay)
        elapsed += delay

    async def resolve(host: str, port: int) -> None:
        nonlocal dns_attempts
        await _resolve_host(host, port)
        dns_attempts += 1
        if dns_attempts == 1:
            raise socket.gaierror("still propagating")

    respx.get(HEALTH).side_effect = [
        httpx.Response(200, json={"ok": "true"}),
        httpx.Response(200 if ready else 503, json={"ok": True}),
    ]
    args = argparse.Namespace(
        personas=None,
        public_base_url="https://host",
        prefix="/persona",
        dry_run=False,
        wait_seconds=2,
    )
    if ready:
        respx.post(ANAM_LLMS).respond(json={"id": "llm"})
        await setup(args, resolve_host=resolve, clock=lambda: elapsed, sleep=sleep)
        assert [str(call.request.url) for call in respx.calls] == [HEALTH, HEALTH, ANAM_LLMS]
        assert waits == [0.5, 1]
    else:
        with pytest.raises(SystemExit, match=HEALTH):
            await setup(args, resolve_host=resolve, clock=lambda: elapsed, sleep=sleep)
        assert [str(call.request.url) for call in respx.calls] == [HEALTH, HEALTH]
        assert waits == [0.5, 1, 0.5]


@pytest.mark.usefixtures("deployment_env")
@pytest.mark.parametrize(
    "braindata", [{"detail": {"error": "unauthorized"}}, {"error": "from proxy"}]
)
@respx.mock
async def test_check_requires_a_healthy_sdk_and_brain_auth(
    braindata: dict[str, object],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("ANAM_LLM_ID", "llm")
    respx.get(HEALTH).respond(json={"ok": True})
    brain = respx.post(BRAIN).respond(401, json=braindata)
    args = argparse.Namespace(public_base_url=None, prefix="/persona", brain=False)
    async with httpx.AsyncClient() as http:
        result = await cli._check(args, http, resolve_host=_resolve_host)
    assert result == (0 if "detail" in braindata else 2)
    assert brain.calls.last.request.headers["Authorization"].startswith("Bearer ixylor-check-")
    assert "brain-secret" not in brain.calls.last.request.headers["Authorization"]
    assert "HTTPS health OK" in capsys.readouterr().out


@pytest.mark.usefixtures("deployment_env")
@respx.mock
async def test_check_reports_missing_provider_env_and_unreachable_routes(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("PERSONA_PROVIDER_ORDER", "anam,tavus")
    respx.get(HEALTH).respond(404)
    respx.post(BRAIN).respond(401, text="not json")
    args = argparse.Namespace(public_base_url=None, prefix="/persona", brain=False)
    async with httpx.AsyncClient() as http:
        assert await cli._check(args, http, resolve_host=_resolve_host) == 2
    output = capsys.readouterr().err
    for missing in (
        "ANAM_LLM_ID",
        "TAVUS_API_KEY",
        "TAVUS_PAL_ID",
        "PERSONA_TAVUS_CALLBACK_SECRET",
    ):
        assert missing in output
    assert HEALTH in output and BRAIN in output


@pytest.mark.usefixtures("deployment_env")
@respx.mock
async def test_check_can_verify_configured_brain_secret_without_starting_work(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("ANAM_LLM_ID", "llm")
    respx.get(HEALTH).respond(json={"ok": True})
    brain = respx.post(BRAIN).mock(
        side_effect=[
            httpx.Response(401, json={"detail": {"error": "unauthorized"}}),
            httpx.Response(400, json={"error": "invalid_request"}),
        ]
    )
    args = argparse.Namespace(
        public_base_url=None,
        prefix="/persona",
        brain=False,
        verify_brain_secret=True,
    )
    async with httpx.AsyncClient() as http:
        assert await cli._check(args, http, resolve_host=_resolve_host) == 0
    assert brain.call_count == 2
    request = brain.calls.last.request
    assert request.headers["Authorization"] == "Bearer brain-secret"
    assert request.content == b"{}"
    assert "brain-secret" not in capsys.readouterr().out


@pytest.mark.usefixtures("deployment_env")
@pytest.mark.parametrize("healthy", [True, False])
@respx.mock
async def test_check_brain_makes_one_azure_request(
    healthy: bool, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    for key, value in {
        "ANAM_LLM_ID": "llm",
        "PERSONA_BRAIN_ORDER": "azure",
        "AZURE_OPENAI_ENDPOINT": "https://azure.invalid",
        "AZURE_OPENAI_DEPLOYMENT": "demo",
        "AZURE_OPENAI_API_KEY": "azure-secret",
        "AZURE_OPENAI_API_VERSION": "2024-10-21",
    }.items():
        monkeypatch.setenv(key, value)
    respx.get(HEALTH).respond(json={"ok": True})
    respx.post(BRAIN).respond(401, json={"detail": {"error": "unauthorized"}})
    azure_requests: list[httpx2.Request] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        azure_requests.append(request)
        if healthy:
            return httpx2.Response(
                200,
                text='data: {"choices": [{"delta": {"content": "OK"}}]}\n\ndata: [DONE]\n\n',
                headers={"Content-Type": "text/event-stream"},
            )
        return httpx2.Response(401, json={"error": {"message": "azure-secret"}})

    # This OpenAI SDK uses the httpx2 transport, which respx does not intercept.
    azure_client = openai.AsyncAzureOpenAI
    transport = httpx2.MockTransport(respond)
    monkeypatch.setattr(
        openai,
        "AsyncAzureOpenAI",
        lambda **kwargs: azure_client(
            http_client=httpx2.AsyncClient(transport=transport), **kwargs
        ),
    )
    args = argparse.Namespace(public_base_url=None, prefix="/persona", brain=True)
    async with httpx.AsyncClient() as http:
        result = await cli._check(args, http, resolve_host=_resolve_host, clock=lambda: 1)
    assert result == (0 if healthy else 2)
    assert [str(request.url) for request in azure_requests] == [
        "https://azure.invalid/openai/deployments/demo/chat/completions?api-version=2024-10-21"
    ]
    streams = capsys.readouterr()
    assert "azure-secret" not in streams.err + streams.out
    assert (
        ("first tokens in 0 ms: 'OK'" in streams.out)
        if healthy
        else ("Brain azure check failed" in streams.err)
    )


@pytest.mark.usefixtures("deployment_env")
def test_check_command_exits_two_without_required_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("PERSONA_PUBLIC_BASE_URL")
    with pytest.raises(SystemExit) as exited:
        cli.main(["check"])
    assert exited.value.code == 2


@pytest.mark.usefixtures("deployment_env")
async def test_setup_dry_run_with_only_anam(capsys: pytest.CaptureFixture[str]) -> None:
    args = argparse.Namespace(
        personas=None, prefix="/persona", public_base_url="https://host", dry_run=True
    )
    await setup(args)
    output = capsys.readouterr().out
    assert ANAM_LLMS in output and TAVUS_PALS not in output


@pytest.mark.usefixtures("deployment_env")
@pytest.mark.parametrize("secret", ["", "x" * 257])
@respx.mock
async def test_check_validates_callback_secret_even_with_anam_order(
    secret: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("ANAM_LLM_ID", "llm")
    monkeypatch.setenv("TAVUS_API_KEY", "also-configured")
    monkeypatch.setenv("PERSONA_TAVUS_CALLBACK_SECRET", secret)
    respx.get(HEALTH).respond(json={"ok": True})
    respx.post(BRAIN).respond(401, json={"detail": {"error": "unauthorized"}})
    args = argparse.Namespace(public_base_url=None, prefix="/persona", brain=False)
    async with httpx.AsyncClient() as http:
        assert await cli._check(args, http, resolve_host=_resolve_host) == 2
    assert "tavus_callback_secret" in capsys.readouterr().err


async def test_setup_refuses_conflicting_deployment_pal_assignment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ANAM_API_KEY", "key")
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    monkeypatch.setenv("TAVUS_PAL_ID", "p1")
    monkeypatch.delenv("PERSONA_PROVIDER_ORDER", raising=False)
    args = argparse.Namespace(
        personas=FIXTURES,
        prefix="/persona",
        public_base_url="https://host",
        dry_run=False,
        replace=True,
    )
    with pytest.raises(SystemExit, match="Conflicting setup settings for Tavus PAL 'p1'"):
        await setup(args)


@pytest.fixture
def no_provider_keys(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "ANAM_API_KEY",
        "ANAM_LLM_ID",
        "PERSONA_BRAIN_MODE",
        "PERSONA_BRAIN_SECRET",
        "PERSONA_PROVIDER_ORDER",
        "TAVUS_API_KEY",
        "TAVUS_DEFAULT_FACE_ID",
        "TAVUS_PAL_ID",
    ):
        monkeypatch.delenv(name, raising=False)


@pytest.mark.usefixtures("no_provider_keys")
async def test_setup_dry_run_without_keys_previews_every_provider(
    capsys: pytest.CaptureFixture[str],
) -> None:
    args = argparse.Namespace(
        personas=None, prefix="/persona", public_base_url="https://host", dry_run=True
    )
    await setup(args)
    output = capsys.readouterr().out
    assert ANAM_LLMS in output and TAVUS_PALS in output
    assert "ANAM_API_KEY or TAVUS_API_KEY" in output
    assert '"default_face_id": "<TAVUS_DEFAULT_FACE_ID>"' in output


@pytest.mark.usefixtures("no_provider_keys")
async def test_setup_dry_run_with_a_tavus_key_still_requires_a_face(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TAVUS_API_KEY", "key")
    args = argparse.Namespace(
        personas=None, prefix="/persona", public_base_url="https://host", dry_run=True
    )
    with pytest.raises(SystemExit, match="variables: TAVUS_DEFAULT_FACE_ID$"):
        await setup(args)
