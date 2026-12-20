<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ixylor/persona/main/.github/assets/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/ixylor/persona/main/.github/assets/logo-light.svg" alt="Ixylor Persona logo: a speaking human profile with a second profile behind it" width="112" height="112">
  </picture>
</p>

<h1 align="center">Ixylor Persona</h1>

<p align="center"><a href="https://ixylor-persona.vercel.app"><strong>Website and guide</strong></a> · <a href="https://ixylor-persona.vercel.app/docs/quick-start">Quick start</a> · <a href="https://ixylor-persona.vercel.app/docs">Docs</a></p>

[![CI](https://github.com/ixylor/persona/actions/workflows/ci.yml/badge.svg)](https://github.com/ixylor/persona/actions/workflows/ci.yml)
[![PyPI](https://img.shields.io/pypi/v/ixylor-persona?label=ixylor-persona)](https://pypi.org/project/ixylor-persona/)
[![npm](https://img.shields.io/npm/v/@ixylor/persona?label=%40ixylor%2Fpersona)](https://www.npmjs.com/package/@ixylor/persona)
[![npm](https://img.shields.io/npm/v/@ixylor/persona-react?label=%40ixylor%2Fpersona-react)](https://www.npmjs.com/package/@ixylor/persona-react)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Real-time talking-avatar conversations on **Anam** and **Tavus**, driven by **your own LLM**, with automatic and
manual failover between providers, real push to talk, and a ready-made React room UI.

No media relay and no LiveKit: each provider streams over its own WebRTC (Anam JS SDK, Daily for Tavus). Your
server keeps the provider keys, the system prompt and the conversation history; the browser only ever gets
short-lived session credentials.

## Packages

| Package                                                                        | Install                             | What it is                                                                                       |
| ------------------------------------------------------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------ |
| [`ixylor-persona`](https://pypi.org/project/ixylor-persona/)                   | `pip install ixylor-persona`        | FastAPI server SDK: personas, sessions, provider credentials, brain endpoint, failover, webhooks |
| [`@ixylor/persona`](https://www.npmjs.com/package/@ixylor/persona)             | `npm install @ixylor/persona`       | Framework-agnostic browser client: provider adapters, session, failover, devices, push to talk   |
| [`@ixylor/persona-react`](https://www.npmjs.com/package/@ixylor/persona-react) | `npm install @ixylor/persona-react` | React hooks and the themable, accessible `<PersonaRoom/>` UI (React 18 and 19)                   |

## Features

- **Your own brain.** One OpenAI-compatible streaming endpoint on your server serves both providers. You write an
  async generator; the SDK owns history, which survives failover.
- **Failover.** Ordered provider list per persona. Start timeouts, media stalls and provider errors switch to the next
  provider in the same room, keeping transcript, input mode and devices. `switchProvider()` switches manually.
- **Real push to talk.** While the talk key is held the avatar stays silent, even if the provider detects a pause.
  On release, everything said during the hold goes to your brain as one message and the avatar replies once.
- **Cost safety.** Provider-side session caps, an explicit stop on every path (end, failover, error, page close),
  a heartbeat watchdog, an orphan sweeper, a concurrency budget and a `kill-all` command. Cleanup only ever touches
  sessions this SDK can prove it created, so it is safe on provider accounts shared with other apps.
- **Security.** Provider keys and the brain secret never reach the browser; every session route requires a
  per-session bearer token; Tavus webhooks are signature-checked on the raw body.
- **Transcripts.** Live captions in the browser, and final turns delivered to your server through `on_transcript`.
- **Accessible UI.** Semantic buttons, visible focus, full keyboard use, an `aria-live` transcript and CSS-variable
  theming with a built-in dark theme.

## How it works

```text
 Browser                       Your server                    Provider
 @ixylor/persona               ixylor-persona                 Anam or Tavus
    |                              |                              |
    |  1. POST /sessions           |                              |
    |----------------------------->|  2. start a capped session   |
    |                              |     (server-side API key)    |
    |                              |----------------------------->|
    |  3. short-lived grant        |                              |
    |     + per-session token      |                              |
    |<-----------------------------|                              |
    |  4. video, audio and mic over the provider's WebRTC         |
    |<===========================================================>|
    |                              |  5. POST /brain/...          |
    |                              |     (brain secret)           |
    |                              |<-----------------------------|
    |                              |  6. your brain (or the       |
    |                              |     built-in LLMs) streams   |
    |                              |----------------------------->|
    |  7. the avatar speaks the reply                             |
    |<------------------------------------------------------------|
    |  heartbeat every 10 s        |                              |
    |----------------------------->|                              |
    |  end, failover or tab close  |  stop the provider session   |
    |----------------------------->|----------------------------->|
```

1. **The browser asks your server for a session.** Your server checks your `authorize` hook and the concurrency
   budget, starts the provider session with its own API key and a hard length cap, and returns a short-lived
   grant (an Anam session token or a Daily room URL for Tavus) plus a token that only works for this session.
2. **The browser connects straight to the provider.** Video, audio and the microphone travel over the provider's
   own WebRTC (Anam JS SDK, Daily for Tavus). Your server never relays media, so it stays small and cheap.
3. **The provider asks your brain for each reply.** Both providers call one OpenAI-compatible endpoint on your
   server, authenticated with the brain secret. The SDK adds the persona prompt and the conversation history,
   calls your `brain(ctx)` async generator and streams the tokens back; the avatar speaks them as they arrive.
4. **Failover.** If the provider does not start in time (`start_timeout_ms`, default 15 s), its media stalls
   (`media_stall_ms`, default 8 s) or it reports an error, the browser asks your server for the next provider in
   the persona's `failover.order`. The server stops the old session first, then starts the next one. The room,
   transcript, conversation history, input mode and selected devices are kept. `switchProvider()` can also
   switch on demand, including to an earlier provider.
5. **Cleanup and cost safety.** Provider sessions are billed until they stop, so there are several independent
   layers: a provider-side length cap on every session, an explicit stop on every path (end, failover, error,
   page close), a heartbeat watchdog that ends sessions whose browser went away (no heartbeat for 30 s), an
   orphan sweeper on startup and every 5 minutes for sessions a crashed server left behind, a concurrency budget,
   and the `kill-all` command.

**Why this is safe.** Provider API keys, the brain secret and your system prompt stay on your server; the browser
only gets credentials that expire and that cover a single session. Every session route checks that session's
token, and Tavus webhooks are signature-checked on the raw body. Cleanup only ever touches sessions this SDK can
prove it created (two independent ownership marks must agree), so it is safe on provider accounts shared with
other apps.

## Quick start

Build the persona in your authenticated FastAPI endpoint and send the resulting grant to the
browser. The [Quick start guide](https://ixylor-persona.vercel.app/docs/quick-start) walks through
deployment, setup and connecting `PersonaRoom` with `createSession`.

## Optional static persona workflow

### 1. Persona (`personas/coach.json`)

```json
{
  "name": "coach",
  "prompt": "You are a calm, concise sales coach.",
  "greeting": "Hi, I'm your coach. What are we practising today?",
  "failover": { "order": ["anam", "tavus"] },
  "input": { "mode": "push_to_talk" },
  "max_session_seconds": 900,
  "providers": {
    "anam": { "avatar_id": "<anam-avatar-id>", "voice_id": "<anam-voice-id>" },
    "tavus": {
      "face_id": "<tavus-face-id>",
      "tts": { "engine": "cartesia", "external_voice_id": "<cartesia-voice-id>" }
    }
  }
}
```

`input.mode` is `push_to_talk` or `hands_free`. `personas` accepts a folder or a single file (`.json`, or `.yaml` /
`.yml`, still supported) holding one persona or a list of them.

**Personas from code, an API or a database.** You can skip files entirely:

```python
server = PersonaServer(personas=[{"name": "coach", ...}], ...)  # plain dicts or Persona objects

server.set_persona(persona_dict)  # add or replace at runtime; new sessions use it
server.remove_persona("coach")


async def load_persona(name: str) -> dict | None:  # called for names that are not registered
    return await db.fetch_persona(name)


server = PersonaServer(personas=[], persona_loader=load_persona, ...)
```

Every persona is validated with the same rules, wherever it comes from. Sessions that are already running keep
the persona they started with.

### 2. Register provider resources (once per deployment)

Set `ANAM_API_KEY`, `TAVUS_API_KEY`, `PERSONA_PUBLIC_BASE_URL` and separate random values for
`PERSONA_BRAIN_SECRET` and `PERSONA_TAVUS_CALLBACK_SECRET`. The CLI also reads these values from
`.env` in the current directory. Start FastAPI with a public HTTPS tunnel before registering so the
CLI can reach `/persona/health`. Use the same HTTPS URL as `PERSONA_PUBLIC_BASE_URL`.
The [Quick start](https://ixylor-persona.vercel.app/docs/quick-start) shows how to mount health before
you have provider IDs.

```sh
ixylor-persona setup --personas ./personas --public-base-url https://your-public-url --dry-run
ixylor-persona setup --personas ./personas --public-base-url https://your-public-url
```

Save the printed `ANAM_LLM_ID` and `TAVUS_PAL_ID` in your server environment. `--personas` is optional.
Without it, set `TAVUS_DEFAULT_FACE_ID` when creating or replacing the deployment PAL. Explicit
`providers.tavus.pal_id` values take precedence. Re-run `setup --replace` if the public URL or brain
secret changes. Setup keeps retrying health readiness for up to `--wait-seconds` (60 by default) and
reports provider registration failures with a masked error body. After restarting FastAPI, run
`ixylor-persona check` to verify the deployment. Add `--brain` to make one test call to your primary
built-in model.

### 3. Server

Save this as `app.py` after adding the setup IDs. The sample brain returns a fixed reply you can
replace with your LLM stream.

```python
import os
from fastapi import FastAPI
from ixylor_persona import BrainContext, PersonaServer


async def brain(ctx: BrainContext):
    yield "Hi, what would you like to practise today?"


server = PersonaServer(
    personas="./personas",
    brain=brain,
    public_base_url=os.environ["PERSONA_PUBLIC_BASE_URL"],
    anam_api_key=os.environ["ANAM_API_KEY"],
    tavus_api_key=os.environ["TAVUS_API_KEY"],
    brain_secret=os.environ["PERSONA_BRAIN_SECRET"],
    tavus_callback_secret=os.environ["PERSONA_TAVUS_CALLBACK_SECRET"],
    anam_llm_id=os.environ["ANAM_LLM_ID"],
    tavus_pal_id=os.environ["TAVUS_PAL_ID"],
)
app = FastAPI(lifespan=server.lifespan)  # runs the watchdog, sweeper and shutdown drain
app.include_router(server.router, prefix="/persona")
```

Start with `uvicorn app:app --port 8000` after exporting the server settings. If you saved the settings
in `.env`, pass `--env-file .env` to Uvicorn instead.

If your app already has a lifespan, enter the SDK lifespan inside it after your own startup code.
`POST /sessions` returns `503 server_not_started` until the watchdog and sweeper are running.

```python
from contextlib import asynccontextmanager


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Start your application resources here.
    async with server.lifespan(app):
        yield
    # Close your application resources here.


app = FastAPI(lifespan=lifespan)
app.include_router(server.router, prefix="/persona")
```

### 4. Browser

```tsx
import { PersonaProvider, PersonaRoom } from '@ixylor/persona-react';
import '@ixylor/persona-react/styles.css';

export function Coach() {
  return (
    <PersonaProvider baseUrl="/persona">
      <PersonaRoom
        persona="coach"
        onTranscript={(turn) => {
          if (turn.final) console.log(turn.role, turn.text);
        }}
      />
    </PersonaProvider>
  );
}
```

Not using React? `@ixylor/persona` exposes the same features through `PersonaClient` and `PersonaSession`; see the
[browser client guide](https://ixylor-persona.vercel.app/docs/browser-client).

## Configuration

`failover.order` is optional. If omitted, the persona inherits `PersonaServer(provider_order=...)`,
or `PERSONA_PROVIDER_ORDER=tavus,anam` when using `PersonaServer.from_env`. The built-in default tries Anam
before Tavus. Inherited orders keep only providers configured on both the server and the persona.

Environment variables used by the server (see [`.env.example`](https://github.com/ixylor/persona/blob/main/.env.example)):

| Variable                        | Purpose                                                 |
| ------------------------------- | ------------------------------------------------------- |
| `ANAM_API_KEY`                  | Anam API key (server only)                              |
| `TAVUS_API_KEY`                 | Tavus API key (server only)                             |
| `PERSONA_BRAIN_SECRET`          | Bearer secret the providers send to your brain endpoint |
| `PERSONA_TAVUS_CALLBACK_SECRET` | Secret used to verify Tavus webhook signatures          |
| `PERSONA_PUBLIC_BASE_URL`       | Public HTTPS URL where providers can reach your server  |
| `ANAM_LLM_ID`                   | Custom LLM id printed by `ixylor-persona setup`         |
| `ANAM_API_KEY_ID`               | Optional: id of the Anam key above; narrows listings    |

Useful `PersonaServer` options: `on_transcript`, `on_session_event`, `authorize` (your auth check for new sessions;
set it whenever real provider keys are configured), `store` (a custom `SessionStore` for persistence; run exactly
one worker process either way),
`max_concurrent_sessions` (default 3), `heartbeat_timeout_seconds` (default 30) and `dev_mode` (Tavus test mode).
`on_transcript` and `on_session_event` run in the background with a 10 s limit. `authorize` runs before
session creation and returns `503 authorize_timeout` if it exceeds 10 s.

Rate-limit session creation per user and/or IP in your application. Use your app's authentication and rate
limiter in `authorize`, and return a stable `user_id` to enable `max_sessions_per_user`.

```python
from fastapi import HTTPException, Request


async def authorize(request: Request):
    user = await authenticate(request)
    if user is None:
        return None
    user_id = str(user.id)
    if not await rate_limiter.allow(user_id):
        raise HTTPException(429, detail={"error": "rate_limited"})
    return {"user_id": user_id}
```

Pass `authorize=authorize` to `PersonaServer`. Set `max_sessions_per_user` to a positive limit to cap concurrent
sessions per authenticated user (default `None`). Exceeding it returns `429 user_session_limit`. Manual switches
are capped at three per session by default (`max_switches_per_session`, `429 switch_limit_reached`). Automatic
failover has its own existing deadline and attempt budget. Session metadata is limited to 8 KiB of compact
UTF-8 JSON, and client transcript requests to 50 turns of up to 4,000 characters each. Oversized fields return 422. Tavus webhook bodies over 256 KiB return 413. The in-memory store retains the latest 500 turns per session.

**Concurrency.** `max_concurrent_sessions` is this SDK's own budget; it counts every provider attempt that may still
be billed. Provider plans have their own account-wide limits, shared with every other app on the same key: Anam
publishes 1 / 1 / 3 / 5 / 10 concurrent sessions (Free / Starter / Explorer / Growth / Professional), Tavus 1 / 3 / 10
(Free / Starter / Growth). Keep the SDK budget at or below what your plans leave free; a provider at its limit
answers with a concurrency error and the SDK fails over.

**Data retention (Anam).** Every Anam session token sets `sessionOptions.dataRetention` explicitly. Video recording
is off by default; transcripts are kept by default because the server fetches Anam's transcript after each stop
to reconcile it. Change either per persona:

```json
"providers": { "anam": { "data_retention": { "recording": false, "transcripts": true } } }
```

**Voice parity on failover.** ElevenLabs and Cartesia voices can be the same voice on both providers: import the
voice into Anam and give Tavus the vendor's voice id. Declare the source voice as
`providers.anam.voice_source: { vendor: cartesia, voice_id: '...', model: sonic-3 }`; `ixylor-persona setup` then
warns when Tavus would use a different voice. Fish Audio voices are Anam-only (Tavus has no Fish engine), so setup
refuses a Fish source voice when Tavus is also in the failover order. For a private Tavus voice, put the name of a
server environment variable holding the vendor key in `providers.tavus.tts.api_key_env`; setup reads it when it
registers the PAL and never prints or logs it.

Provider-facing URLs must be HTTPS: `setup` rejects any other `--public-base-url`.

## Cost safety commands

After a hard crash (SIGKILL or OOM) with `InMemoryStore`, live sessions run until their provider-side
`max_session_seconds` cap. Use a persistent `SessionStore` for faster recovery.

The CLI loads `.env` from the current directory. Use `--env-file PATH` to select another file. Existing
shell variables take precedence. Each command below reports skipped providers and exits with code 2 if
neither API key is set. `kill-all` stops every SDK-owned session on the configured keys across all deployments.

```sh
ixylor-persona status            # count of open sessions created by this SDK, per provider
ixylor-persona list              # list them
ixylor-persona kill-all          # end them (asks for confirmation)
ixylor-persona kill-all --yes    # end them without asking (scripts and CI)
```

## Run the demo

[`examples/fastapi-server`](https://github.com/ixylor/persona/tree/main/examples/fastapi-server) and
[`examples/nextjs-app`](https://github.com/ixylor/persona/tree/main/examples/nextjs-app) are standalone apps that
install the published packages, so you can copy them out of the repo. The demo starts real provider sessions,
which are billed, so it is capped: one session at a time, five session starts per minute per address and five
minutes per session.

1. Copy the two example folders and install them: `pip install -r requirements.txt` in the server folder,
   `npm install` in the web folder.
2. Expose port 8000 with an HTTPS tunnel and fill in `.env` next to `app.py` from
   [`.env.example`](https://github.com/ixylor/persona/blob/main/.env.example): the provider keys, the brain and
   webhook secrets, `PERSONA_PUBLIC_BASE_URL` (the tunnel URL) and `PERSONA_DEMO_ACCESS_KEY` (the page asks for it).
3. Start the server with `PERSONA_MODE=fake` for the first setup so the tunnel can reach health.
   Register the provider resources and save the printed IDs (`ANAM_LLM_ID`, `TAVUS_PAL_ID`) in `.env`:
   `ixylor-persona setup --personas ./personas --public-base-url https://your-tunnel-url`.
4. Restart the server in real mode with `uvicorn app:app --port 8000` and start the web app with `npm run dev`, then open
   <http://localhost:3000>.
5. Afterwards, `ixylor-persona list` should show no open sessions.

Each example's README has the details.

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

## Development

```sh
# Python (from packages/python)
uv run pytest -q --cov=ixylor_persona --cov-branch --cov-fail-under=95
uv run ruff check . && uv run ruff format --check . && uv run mypy

# JavaScript (from the repo root)
npm run build && npm run lint && npm run typecheck && npm run test:coverage && npm run e2e
```

Provider calls are mocked in every test; nothing in the test suites talks to Anam or Tavus. Inside the repo the
examples run against the local packages (npm workspaces and `uv run --project ../../packages/python`); see
[CONTRIBUTING.md](https://github.com/ixylor/persona/blob/main/CONTRIBUTING.md).

## Releases

See [GitHub Releases](https://github.com/ixylor/persona/releases) for changes in each version.

## License

[MIT](LICENSE) © Vikas Patel
