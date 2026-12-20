
# ixylor-persona

**Website and guide:** [ixylor-persona.vercel.app](https://ixylor-persona.vercel.app) · [Quick start](https://ixylor-persona.vercel.app/docs/quick-start)

FastAPI server SDK for Anam and Tavus avatar sessions with your own streaming brain.

## Install

```sh
pip install ixylor-persona
```

## Quickstart

Use `build_persona` and `await server.create_session` inside your own authenticated endpoint.
[Quick start](https://ixylor-persona.vercel.app/docs/quick-start) shows the complete flow.
The example below uses the optional SDK route with a static persona.


```python
import os
from fastapi import FastAPI
from ixylor_persona import PersonaServer, BrainContext


async def brain(ctx: BrainContext):
    async for token in my_llm.stream(system=ctx.persona.prompt, messages=ctx.messages):
        yield token


server = PersonaServer(
    personas="./personas",
    brain=brain,
    public_base_url="https://my-tunnel.example.com",
    anam_api_key=os.environ["ANAM_API_KEY"],
    tavus_api_key=os.environ["TAVUS_API_KEY"],
    brain_secret=os.environ["PERSONA_BRAIN_SECRET"],
    tavus_callback_secret=os.environ["PERSONA_TAVUS_CALLBACK_SECRET"],
    anam_llm_id=os.environ["ANAM_LLM_ID"],
    tavus_pal_id=os.environ.get("TAVUS_PAL_ID"),
)
# The lifespan runs the heartbeat watchdog and orphan sweeper, and on graceful shutdown
# drains active sessions and confirms provider stops within a 10 s drain budget.
app = FastAPI(lifespan=server.lifespan)
app.include_router(server.router, prefix="/persona")
```

`POST /sessions` returns `503 server_not_started` until the SDK lifespan is running. If your app
already has a lifespan, wrap its `yield` in `async with server.lifespan(app):`.

### Built-in LLMs

Install the extras you use with `pip install 'ixylor-persona[azure,anthropic,google]'`.
Set `PERSONA_BRAIN_ORDER=anthropic,google`, `ANTHROPIC_API_KEY`, `PERSONA_GOOGLE_MODEL`
and `GEMINI_API_KEY` alongside the server settings. Use
`PersonaServer.from_env(personas="./personas")` to try the models in order.
Set `PERSONA_BRAIN_EXHAUSTED_LINE=` to end silently if all fail. Keep keys server-side.

### Personas

`personas` is a folder or file of JSON personas (`.yaml` / `.yml` still work), or a list of
`Persona` objects or plain dicts. At runtime, `server.set_persona(...)` adds or replaces one and
`server.remove_persona(name)` removes it; `persona_loader=async_fn(name)` loads names that are not
registered (from your API or database). Running sessions keep the persona they started with.

### Deployment: a single worker

Run a single worker process (`uvicorn app:app --workers 1`). The concurrency budget, brain runs,
push-to-talk commits and the watchdog live in the process, so several workers would each
admit their own sessions and answers, even with a shared store. After a hard crash (SIGKILL
or OOM) with `InMemoryStore`, live sessions run until their provider-side `max_session_seconds`
cap. Use a persistent `SessionStore` for faster recovery. `InMemoryStore` retains the latest
500 turns per session. A custom store's `update()` must preserve `history`, which is managed
through `append_turn()`.

Without an `authorize` hook anyone who can reach `POST /sessions` can start paid provider
sessions. The server logs `security.authorize_missing` at startup when real keys are set.
Rate-limit creation per user or IP inside your `authorize` hook. It has a 10-second timeout
(`503 authorize_timeout`). If the hook returns a string `user_id`, you can set
`max_sessions_per_user` to cap simultaneous sessions for that user. Set
`max_switches_per_session` to change the default limit of three manual provider switches.

## Setup

Start the app behind its public HTTPS URL so `/persona/health` can answer. Use the setup bootstrap
in [Quick start](https://ixylor-persona.vercel.app/docs/quick-start) before you have provider IDs.
Run `ixylor-persona setup --public-base-url https://example.com --dry-run` to inspect masked requests.
Remove `--dry-run` to register the deployment resources. Save the printed `ANAM_LLM_ID` and
`TAVUS_PAL_ID`, restart your app and run `ixylor-persona check`. Add `--brain` to make a single
test call to the primary built-in model. With Azure, use `AZURE_OPENAI_API_VERSION`.

For Tavus setup, supply `TAVUS_DEFAULT_FACE_ID` or pass `--personas` to use a face from the files.
`--personas` also enables voice parity checking and management of explicit PAL IDs. Pass `--replace`
after the public URL or brain secret changes. Live setup waits for DNS and HTTPS health up to
`--wait-seconds` (60 by default) and prints masked provider HTTP diagnostics on failure.

## Runtime personas

In your authenticated endpoint, call `build_persona(prompt=..., anam=AnamSettings(...))`
with settings from an allow-list or your database. Call
`await server.create_session(persona, user_id=...)` and return `grant.model_dump(mode="json")`.
Map `SessionStartError` with `HTTPException(e.http_status, e.to_dict())`. The SDK validates
the provider order and brain before billable startup. Call
`await server.validate_persona(persona, check="strict")` to validate a saved draft.

Wire your endpoint to `PersonaRoom` with `createSession={() => fetch(...)}`, or pass a
successful grant to `client.connect({ grant })`. Keep the SDK router and lifespan mounted.
The SDK start route still accepts a registered persona name.
[Runtime personas guide](https://ixylor-persona.vercel.app/docs/runtime-personas)

Tavus uses `TAVUS_PAL_ID` for deployment defaults. Explicit persona PALs take precedence.
The SDK creates custom PAL variants on demand and reuses PALs with verified ownership.
Use `InMemoryStore(tavus_pal_cache_path="tavus-pals.sqlite")` for a persistent bounded PAL cache.

## Cost safety commands

`ixylor-persona status` counts this SDK's open sessions, `ixylor-persona list` lists them and
`ixylor-persona kill-all` ends every SDK-owned session on the configured keys across all deployments
(`--yes` skips confirmation). The CLI loads `.env` automatically and accepts `--env-file PATH`.
Status, list and kill-all report skipped providers and return exit code 2 when no keys are set.

## Routes

`POST /sessions` returns a `SessionGrant` with a `client_token`. Every later session route
requires `Authorization: Bearer <client_token>` (401 `{"error":"unauthorized"}` otherwise).
`/end` also accepts `{"client_token": "..."}` as the body, so `navigator.sendBeacon` can send
it. The token stays the same across failover. `GET /sessions/{sid}` never returns the
`authorize` hook's result.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Public HTTPS readiness response `{"ok":true}` |
| POST | `/sessions` | Create session and provider grant |
| POST | `/sessions/{sid}/failover` | Switch provider |
| POST | `/sessions/{sid}/provider-session` | Record Anam session ID |
| POST | `/sessions/{sid}/heartbeat` | Keep the session alive (every 10 s) |
| POST | `/sessions/{sid}/turn` | Push-to-talk mode switch and commit |
| POST | `/sessions/{sid}/transcript` | Store client echo |
| POST | `/sessions/{sid}/end` | End session |
| GET | `/sessions/{sid}` | Get state and transcript |
| POST | `/brain/v1/chat/completions` | Brain SSE (also `/brain/chat/completions`, `/brain/v1/v1/chat/completions`) |
| POST | `/webhooks/tavus` | Signed Tavus callbacks |
