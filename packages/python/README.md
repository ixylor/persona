
# ixylor-persona

**Website and guide:** [ixylor-persona.vercel.app](https://ixylor-persona.vercel.app) · [Quick start](https://ixylor-persona.vercel.app/docs/quick-start)

FastAPI server SDK for Anam and Tavus avatar sessions with your own streaming brain.

## Install

```sh
pip install ixylor-persona
```

## Quickstart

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
)
# The lifespan runs the heartbeat watchdog and orphan sweeper, and on graceful shutdown
# ends every active session and confirms provider stops (bounded to 10 s). Without it,
# nothing stops sessions whose browser disappeared.
app = FastAPI(lifespan=server.lifespan)
app.include_router(server.router, prefix="/persona")
```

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
admit their own sessions and answers, even with a shared store. The default `InMemoryStore`
forgets active sessions on restart (the orphan sweeper then ends them once they are older
than the longest session cap + 120 s); a custom `SessionStore` adds persistence. A store's
`update()` must not overwrite `history` (only `append_turn()` changes it).

Without an `authorize` hook anyone who can reach `POST /sessions` can start paid provider
sessions; the server logs `security.authorize_missing` at startup when real keys are set.

## Setup

Run `ixylor-persona setup --personas ./personas --public-base-url https://example.com --dry-run`
to inspect masked provider requests. Remove `--dry-run` to register resources, then save the
printed Anam LLM ID as `ANAM_LLM_ID` and each Tavus PAL ID in its persona file. Existing
resources (`ANAM_LLM_ID` set, a persona with `pal_id`) are kept and reported; they point at
the URL and secret they were created with, so pass `--replace` after the public URL or the
brain secret changes.

## Cost safety commands

`ixylor-persona status` counts this SDK's open sessions, `ixylor-persona list` lists them and
`ixylor-persona kill-all` ends them after asking (`--yes` skips the question for scripts and CI).

## Routes

`POST /sessions` returns a `SessionGrant` with a `client_token`. Every later session route
requires `Authorization: Bearer <client_token>` (401 `{"error":"unauthorized"}` otherwise).
`/end` also accepts `{"client_token": "..."}` as the body, so `navigator.sendBeacon` can send
it. The token stays the same across failover. `GET /sessions/{sid}` never returns the
`authorize` hook's result.

| Method | Path | Purpose |
|---|---|---|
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
