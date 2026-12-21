# ixylor-persona

`ixylor-persona` is the FastAPI server SDK for starting, controlling and ending Anam and Tavus avatar sessions.

```sh
pip install ixylor-persona uvicorn
```

The server returns a short-lived session grant to [`@ixylor/persona`](https://www.npmjs.com/package/@ixylor/persona) in the browser. Use [`@ixylor/persona-react`](https://www.npmjs.com/package/@ixylor/persona-react) when you want a React room or hooks.

## How configuration works

| Step | Where it lives |
| --- | --- |
| One-time setup per deployment | For the SDK brain, put provider keys, the public HTTPS URL and secrets in the server environment. Run `ixylor-persona setup` once. It creates the Anam LLM and Tavus PAL for the providers you use and prints `ANAM_LLM_ID` and `TAVUS_PAL_ID` to add to the environment. Run `ixylor-persona check` to verify readiness. Rerun setup with `--replace` only if the public URL changes. This is the only integration step that uses the CLI. Provider-hosted deployments skip setup. |
| Everything else at runtime | Pass deployment settings to `PersonaServer(...)` or read the same environment with `PersonaServer.from_env()`. Configure your own brain function or `brains=` and `brain_order` in code. Build each persona with `build_persona(...)` and start it with `create_session(...)`. Resolve prompt, provider order, avatar or face, voice, greeting and limits from your customer's request or database. Persona files and environment-based demo persona IDs are optional. |

### A. Your own LLM through the SDK brain

Use an async brain function or built-in Azure OpenAI, Anthropic or Google adapters with a fallback order. Install the matching extra for a built-in adapter, for example `pip install "ixylor-persona[anthropic]"`. This path needs a stable public HTTPS origin pointed at FastAPI.

Export `ANAM_API_KEY` and/or `TAVUS_API_KEY`, `PERSONA_PUBLIC_BASE_URL`, `PERSONA_BRAIN_SECRET` and, for Tavus, a separate `PERSONA_TAVUS_CALLBACK_SECRET`. Tavus requires a seed face for the deployment PAL. Supply `TAVUS_DEFAULT_FACE_ID` during setup. Each session chooses its face in code. Start FastAPI so the public origin can reach `/persona/health`, then run:

```sh
ixylor-persona setup --public-base-url https://avatar.example.com
# Save the printed IDs in the server environment and restart FastAPI.
ixylor-persona check
```

### B. The provider's own LLM

Use `PersonaServer.from_env(brain_mode="provider")` with the relevant provider keys. There is no CLI setup or public URL for the brain. Use one of these resource configurations when calling `build_persona(brain="provider", ...)`:

- `AnamSettings(avatar_id=..., voice_id=..., llm_id=...)` uses a built-in or customer-owned Anam LLM with your persona's `prompt`.
- `AnamSettings(persona_id=...)` uses a saved Anam persona's prompt, avatar, voice and LLM. You can override its prompt, avatar or voice for a session.
- `TavusSettings(face_id=..., pal_id=...)` uses the hosted PAL's LLM and system prompt.

The provider supplies transcripts. This path gives up the SDK's LLM fallback chain and server-side brain hooks. Provider failover still works. Set `brain="sdk"` or `brain="provider"` on an individual provider settings object to mix modes in one persona. Configure the SDK brain and its deployment resources for providers using it. Use `PERSONA_BRAIN_MODE=provider` if you want the optional `check` command to confirm the provider-only configuration.

## Add a Start endpoint

Save this as `app.py` and run `uvicorn app:app --workers 1`. Set a random `APP_SESSION_TOKEN` for this example. Replace the example bearer token with your app's authentication and load the approved preset from your app or database.

```python
import os
from collections.abc import AsyncIterator
from hmac import compare_digest
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from ixylor_persona import (
    AnamSettings,
    BrainContext,
    PersonaServer,
    SessionStartError,
    build_persona,
)
from pydantic import BaseModel

bearer = HTTPBearer(auto_error=False)
app_token = os.environ["APP_SESSION_TOKEN"].encode()


def require_user(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
) -> str:
    supplied = credentials.credentials.encode() if credentials else b""
    if not supplied or not compare_digest(supplied, app_token):
        raise HTTPException(401, detail={"error": "unauthorized"})
    return "example-user"


async def brain(ctx: BrainContext) -> AsyncIterator[str]:
    yield f"You said: {ctx.messages[-1]['content']}"


async def disable_sdk_start(_request: Request) -> None:
    return None


server = PersonaServer.from_env(
    brain=brain,
    authorize=disable_sdk_start,
    max_sessions_per_user=1,
)
app = FastAPI(lifespan=server.lifespan)
app.include_router(server.router, prefix="/persona")


class StartRequest(BaseModel):
    input_mode: Literal["hands_free", "push_to_talk"] | None = None


@app.post("/api/avatar/start")
async def start(
    data: StartRequest,
    user_id: Annotated[str, Depends(require_user)],
) -> dict[str, object]:
    try:
        persona = build_persona(
            prompt="Keep replies short and friendly.",
            greeting="Hello! What would you like to practise?",
            providers=["anam"],
            anam=AnamSettings(avatar_id="your-avatar-id", voice_id="your-voice-id"),
            max_session_seconds=120,
        )
        grant = await server.create_session(persona, user_id=user_id, input_mode=data.input_mode)
    except SessionStartError as error:
        raise HTTPException(error.http_status, detail=error.to_dict()) from None
    return grant.model_dump(mode="json")
```

The browser Start sequence is microphone permission and a working track, this endpoint creating the grant, then connection with the grant. Call `client.prepareMicrophone()` before sending the Start request when using `connect({ grant })`. With `connect({ createSession })` or `<PersonaRoom createSession={...} />`, the browser SDK performs pre-flight before calling this endpoint. Denied permission leaves the endpoint untouched.

For path B, use `brain_mode="provider"` in the server construction in place of `brain=brain` and select one of the hosted resources above. The same endpoint, grant and browser code apply. The mounted router handles heartbeats, failover, turns and end requests.

## API reference

Types and defaults below come from the package signatures and models. `BrainMode` is `"sdk" | "provider"`, `ProviderName` is `"anam" | "tavus"`, and `InputMode` is `"hands_free" | "push_to_talk"`. Provider settings constructors also validate nested mappings. All arguments to `PersonaServer`, `PersonaServer.from_env`, `build_persona` and the settings models are keyword-only.

<!-- BEGIN GENERATED PYTHON API -->

### `PersonaServer(...)`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `personas` | `str \| Path \| Sequence[Persona \| Mapping[str, object]]` | `()` | Optional registered personas from a file, directory, or sequence of models or mappings. |
| `persona_loader` | `Callable[[str], Awaitable[Persona \| Mapping[str, object] \| None]] \| None` | `None` | Async lookup for unregistered persona names, returning a model, mapping or None. |
| `brain` | `Brain \| None` | `None` | Custom SDK brain function returning an async stream of reply text. |
| `brains` | `Mapping[str, LLMAdapter \| Brain] \| None` | `None` | Named SDK model adapters or brain functions. |
| `brain_order` | `Sequence[str] \| None` | `None` | Model fallback order. Defaults to configured built-ins in registry order, followed by custom names. |
| `brain_options` | `Mapping[str, object] \| None` | `None` | FallbackBrain keyword options such as timeout, circuit breaker, retries and exhausted line. |
| `brain_first_token_timeout_seconds` | `float \| None` | `None` | Maximum wait for the first SDK brain token. None leaves this server-level limit off. |
| `brain_idle_timeout_seconds` | `float \| None` | `None` | Maximum delay between SDK brain tokens. None leaves this server-level limit off. |
| `brain_mode` | `BrainMode` | `'sdk'` | Default brain mode for personas. Provider mode supports a server without its own brain. |
| `public_base_url` | `str \| None` | `None` | Public HTTPS origin for the SDK brain and Tavus callbacks. |
| `anam_api_key` | `str \| None` | `None` | Server-only Anam API key. |
| `tavus_api_key` | `str \| None` | `None` | Server-only Tavus API key. |
| `provider_order` | `Sequence[str] \| None` | `None` | Provider order for personas that inherit it. Defaults to enabled providers in registry order. |
| `brain_secret` | `str \| None` | `None` | Shared bearer secret for SDK brain requests. |
| `tavus_callback_secret` | `str` | `''` | Secret used to verify Tavus signatures when callbacks are configured. |
| `anam_llm_id` | `str \| None` | `None` | Deployment's registered Anam SDK LLM ID. |
| `tavus_pal_id` | `str \| None` | `None` | Deployment PAL ID for SDK mode when the persona has no explicit PAL. |
| `anam_api_key_id` | `str \| None` | `None` | Optional Anam key ID used to scope session discovery. |
| `store` | `SessionStore \| None` | `None` | Session store. Defaults to an InMemoryStore. |
| `on_transcript` | `TranscriptHook \| None` | `None` | Receives final transcript turns with their source. |
| `on_session_event` | `SessionHook \| None` | `None` | Receives session lifecycle events. |
| `authorize` | `AuthHook \| None` | `None` | Checks the SDK's registered-persona start route. Return auth context or None to reject. |
| `prefix` | `str` | `'/persona'` | Public mount path. Match the prefix passed to include_router. |
| `http_client` | `httpx.AsyncClient \| None` | `None` | Inject a caller-owned async HTTP client for provider requests. |
| `adapters` | `dict[ProviderName, ProviderAdapter] \| None` | `None` | Inject provider adapters in place of the built-ins. |
| `brain_keepalive_seconds` | `float` | `10` | Interval between SSE keepalives. |
| `heartbeat_timeout_seconds` | `float` | `30` | Seconds without client contact before watchdog cleanup. |
| `max_concurrent_sessions` | `int` | `3` | Maximum active or unresolved provider attempts across the deployment. |
| `max_switches_per_session` | `int` | `3` | Maximum manual provider switches in one session. |
| `max_sessions_per_user` | `int \| None` | `None` | Optional concurrent session cap per authenticated user ID. |
| `dev_mode` | `bool` | `False` | Use Tavus test conversations. |
| `log_json` | `bool` | `False` | Enable structured JSON logs from the SDK. |
| `clock` | `Callable[[], datetime]` | `utcnow` | UTC clock for deadlines and caches, injectable for tests. |
| `preflight_timeout_seconds` | `float` | `8` | Time limit for request-time provider validation. |

### `PersonaServer.from_env(...)`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `personas` | `str \| Path \| Sequence[Persona \| Mapping[str, object]]` | `()` | Same optional registered personas as the constructor. |
| `brain` | `Brain \| None` | `None` | Custom brain function. |
| `brains` | `Mapping[str, LLMAdapter \| Brain] \| None` | `None` | Named brain functions or adapters. |
| `**kwargs` | `object` | Empty | Pass any other PersonaServer argument here. Explicit values override the environment. |

Reads the provider API keys and deployment IDs, `PERSONA_PUBLIC_BASE_URL`, `PERSONA_BRAIN_SECRET`, `PERSONA_TAVUS_CALLBACK_SECRET`, `PERSONA_PROVIDER_ORDER`, `PERSONA_BRAIN_MODE` and optional SDK brain environment settings. When there is no explicit brain, the SDK can load built-in adapters from `PERSONA_BRAIN_ORDER` and their credentials.

### `build_persona(...) → Persona`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `prompt` | `str \| None` | `None` | System prompt for the SDK brain or an Anam LLM. A saved Anam persona supplies its prompt unless overridden; a hosted Tavus PAL supplies its own. |
| `brain` | `BrainMode \| None` | `None` | Brain mode for the persona. None inherits the server default. |
| `greeting` | `str \| None` | `None` | Opening line when supported by the resource. A saved Anam persona supplies its greeting unless overridden. |
| `providers` | `Sequence[ProviderName] \| None` | `None` | Unique providers in primary-first order. Defaults to inheriting the server's order. |
| `anam` | `AnamConfig \| None` | `None` | AnamSettings or the underlying Anam configuration model. |
| `tavus` | `TavusConfig \| None` | `None` | TavusSettings or the underlying Tavus configuration model. |
| `max_session_seconds` | `int` | `900` | Hard session cap from 30 to 3600 seconds. |
| `input_mode` | `InputMode` | `'hands_free'` | Initial microphone interaction mode. |
| `camera_to_provider` | `bool` | `False` | Allow user camera input for Tavus with perception. |
| `perception_to_brain` | `bool` | `False` | Allow current-turn Tavus perception in the SDK brain. |
| `name` | `str \| None` | `None` | Lowercase letters, digits and hyphens. Defaults to a generated name. |

### `AnamSettings`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `avatar_id` | `str \| None` | `None` | Avatar ID. Required for ephemeral personas. |
| `voice_id` | `str \| None` | `None` | Voice ID. Required for ephemeral personas. |
| `llm_id` | `str \| None` | `None` | Provider-mode LLM ID for an ephemeral Anam persona. |
| `persona_id` | `str \| None` | `None` | Provider-mode saved Anam persona ID. Supplies avatar, voice, LLM and prompt; avatar, voice and prompt can be overridden per session. |
| `brain` | `Optional[Literal['sdk', 'provider']]` | `None` | Overrides the persona and server brain mode for Anam. |
| `avatar_model` | `str \| None` | `None` | Optional model override for ephemeral personas. |
| `language` | `str \| None` | `None` | Optional language code for ephemeral personas, such as en. |
| `voice_source` | `VoiceSource \| None` | `None` | Origin of an imported voice for failover parity. |
| `voice_detection` | `VoiceDetection \| None` | `None` | Voice activity and silence settings. |
| `data_retention` | `AnamDataRetention` | `AnamDataRetention()` | Anam recording and transcript settings. |

### `VoiceSource`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `vendor` | `Literal['elevenlabs', 'cartesia', 'fish']` | Required | Voice vendor. The older mapping key provider is also accepted. |
| `voice_id` | `str` | Required | Vendor voice ID. |
| `model` | `str \| None` | `None` | Vendor voice model. |

### `VoiceDetection`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `end_of_speech_sensitivity` | `float \| None` | `None` | Turn detection sensitivity from 0 to 1. |
| `silence_before_auto_end_turn_seconds` | `float \| None` | `None` | Silence before ending a turn, 0.5 to 10 seconds. |
| `silence_before_session_end_seconds` | `float \| None` | `None` | Silence before provider session end, 30 to 7200 seconds. SDK default in its token request is 180. |
| `silence_before_skip_turn_seconds` | `float \| None` | `None` | Silence before Anam prompts the user, 0 to 900 seconds. PTT sends zero. |

### `AnamDataRetention`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `recording` | `bool` | `False` | Store video recording with Anam. |
| `transcripts` | `bool` | `True` | Store Anam transcripts for reconciliation. |

### `TavusSettings`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `face_id` | `str` | Required | Tavus face ID. |
| `pal_id` | `str \| None` | `None` | Explicit PAL ID, required in provider mode. Explicit IDs cannot be combined with runtime variants. |
| `tts` | `TavusTTS \| None` | `None` | Voice settings for an SDK-managed runtime PAL. Ignored at runtime for file personas with an explicit PAL. |
| `perception` | `Literal['off', 'raven-1', 'raven-2']` | `'off'` | Perception model for an SDK-managed runtime PAL. Ignored at runtime for file personas with an explicit PAL. |
| `turn_taking_patience` | `Literal['low', 'medium', 'high']` | `'medium'` | Turn-taking tuning for an SDK-managed runtime PAL. Ignored at runtime for file personas with an explicit PAL. |
| `brain` | `Optional[Literal['sdk', 'provider']]` | `None` | Overrides the persona and server brain mode for Tavus. |

### `TavusVoice`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `engine` | `Literal['cartesia', 'elevenlabs']` | Required | TTS vendor. |
| `external_voice_id` | `str` | Required | Vendor voice ID. |
| `model` | `str \| None` | `None` | Optional vendor model. |
| `api_key_env` | `str \| None` | `None` | Name of a server environment variable holding the private voice key. |

### `await server.create_session(...) → SessionGrant`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `persona` | `Persona` | Required | Validated persona for this session. |
| `metadata` | `Mapping[str, object] \| None` | `None` | Application JSON object, up to 8192 UTF-8 bytes. |
| `user_id` | `str \| None` | `None` | Trusted app user ID for per-user limits. |
| `input_mode` | `InputMode \| None` | `None` | Overrides the persona's initial input mode. |
| `check` | `_Check` | `'ids'` | IDs by default. Strict adds provider/SDK brain probes. None skips remote pre-flight for trusted presets. |

### `await server.validate_persona(...) → ValidationReport`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `persona` | `Persona` | Required | Draft persona to validate without creating a billable session. |
| `check` | `_Check` | `'ids'` | IDs, strict or none, as in create_session. |

### `ValidationReport`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `ok` | `Literal[True]` | `True` | True for a successful report. Definite errors raise SessionStartError. |
| `check` | `Literal['none', 'ids', 'strict']` | Required | Requested validation level. |
| `providers` | `list[typing.Annotated[typing.Literal['anam', 'tavus'], SkipValidation()]]` | Required | Eligible providers in effective order. |
| `primary_llm` | `str \| None` | `None` | First SDK brain in the configured chain, if applicable. |
| `warnings` | `list[ixylor_persona._preflight._ValidationWarning]` | `list()` | Skipped fallback providers, each carrying provider and preflight_unavailable code. |

### `SessionGrant`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `session_id` | `str` | Required | ID shared by all provider attempts in the session. |
| `persona` | `str` | Required | Persona name. |
| `provider` | `Literal['anam', 'tavus']` | Required | Active provider. |
| `attempt` | `int` | Required | Current provider attempt number. |
| `remaining` | `list[typing.Annotated[typing.Literal['anam', 'tavus'], SkipValidation()]]` | Required | Providers still available for automatic failover. |
| `credentials` | `_AnamCredentials \| _TavusCredentials` | Required | Anam or Tavus browser credentials. The discriminator is type. |
| `client_config` | `_ClientConfig` | Required | Startup, media and turn settings for the browser. |
| `max_session_seconds` | `int` | Required | Maximum allowance for the current provider attempt. |
| `deadline_at` | `datetime.datetime` | Required | Absolute session deadline. ISO 8601 when serialized to JSON. |
| `client_token` | `str` | Required | Per-session bearer capability, unchanged across failover. |

### Anam grant credentials

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `type` | `Literal['anam']` | Required | Anam discriminator. |
| `session_token` | `str` | Required | Short-lived Anam token. |

### Tavus grant credentials

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `type` | `Literal['tavus']` | Required | Tavus discriminator. |
| `conversation_id` | `str` | Required | Tavus conversation ID. |
| `room_url` | `str` | Required | Private Daily room URL. |
| `meeting_token` | `str` | Required | Short-lived Daily token. |

### Grant client configuration

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `start_timeout_ms` | `int` | Required | Startup timeout before failover. |
| `media_stall_ms` | `int` | Required | Media stall interval before failover. |
| `input_mode` | `Literal['hands_free', 'push_to_talk']` | Required | Initial browser input mode. |
| `camera_to_provider` | `bool` | Required | Allow the browser to send camera data. |
| `ptt` | `dict[str, object]` | Required | Provider-specific push-to-talk controls. |
| `greeting` | `bool` | `False` | This attempt is expected to speak the opening line. |

### `SessionStartError`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `code` | `str` | Required | Stable machine-readable error code. |
| `message` | `str` | Required | Safe human-readable explanation. |
| `provider` | `ProviderName \| None` | `None` | Provider associated with the error. |
| `field` | `str \| None` | `None` | Configuration or request field associated with the error. |
| `http_status` | `int` | `422` | HTTP response status to use. |
| `details` | `list[dict[str, str]] \| None` | `None` | Optional list of bounded string-only objects describing the failure. |

### `PersonaConfigError`

| Name | Type | Default | Purpose |
| --- | --- | --- | --- |
| `field` | `str` | Required | Invalid or incompatible persona field. |
| `message` | `str` | Required | Safe human-readable explanation. |
| `provider` | `ProviderName \| None` | `None` | Associated provider when available. |

<!-- END GENERATED PYTHON API -->

### Session startup error codes

| Code | HTTP | Meaning |
| --- | --- | --- |
| `invalid_persona` | 422 | Persona fields, settings or a combination are incompatible. Inspect `field`. |
| `invalid_session_input` | 422 | Invalid metadata, user ID, check level or input mode. |
| `anam_avatar_not_found`, `anam_voice_not_found`, `anam_llm_not_found`, `anam_persona_not_found` | 422 | Anam returned a missing ID. |
| `tavus_face_not_found`, `tavus_pal_not_found` | 422 | Tavus returned a missing ID. |
| `tavus_face_not_ready` | 422 | Tavus is still preparing the face. |
| `anam_llm_foreign`, `tavus_pal_foreign`, `tavus_pal_unowned` | 422 | An SDK brain registration points elsewhere, or ownership of a discovered SDK PAL could not be verified. |
| `tavus_combination_invalid`, `tavus_pal_invalid` | 422 | Tavus rejected the strict face/PAL probe or SDK PAL settings. |
| `brain_unavailable` | 422 or 503 | SDK brain configuration is invalid (422) or the strict probe failed (503). |
| `deadline_reached` | 409 | The remaining allowance is too short for another start. |
| `budget_exceeded`, `user_session_limit` | 429 | The deployment or user already has its allowed active sessions. |
| `providers_failed` | 502 | Every eligible start attempt failed. |
| `preflight_unavailable` | 503 | Primary lookup timed out or could not complete. The same failure on a fallback produces a validation warning and removes that provider for this session. |
| `tavus_pal_cache_unavailable`, `session_store_unavailable` | 503 | Required persistence could not be read or written. |
| `server_not_started` | 503 | FastAPI has yet to enter the SDK lifespan. |

`SessionStartError.to_dict()` returns `error`, `message` and, when present, `provider`, `field` and `details`. `PersonaConfigError` extends `SessionStartError`. The browser also handles SDK HTTP route errors such as an expired capability.

## Going to production

- Serve the browser and API over HTTPS. For the SDK brain, preserve the provider-facing hostname and mount prefix.
- Run a single Uvicorn worker with the in-memory store and process-local session locks. Enter the SDK lifespan and allow graceful shutdown.
- Require application auth on paid starts. Enforce per-user and deployment concurrency and a short session limit. Keep provider keys and session grants out of logs.
- Check that **End** releases the provider session and that abandoned sessions expire via the watchdog. Set provider account limits as well.

[Server guide](https://ixylor-persona.vercel.app/docs/server) · [Runtime personas](https://ixylor-persona.vercel.app/docs/runtime-personas) · [Deployment](https://ixylor-persona.vercel.app/docs/deployment) · [Cost safety](https://ixylor-persona.vercel.app/docs/cost-safety)
