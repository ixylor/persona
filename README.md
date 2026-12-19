# Ixylor Persona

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
Browser (React / @ixylor/persona)          Your server (FastAPI + ixylor-persona)          Providers
---------------------------------          --------------------------------------          ---------
connect("coach")  ── POST /sessions ─────▶ create session, start Anam/Tavus  ───────────▶ Anam / Tavus
                  ◀── short-lived grant ─┘
avatar video + audio ◀──────────────────────── provider WebRTC ─────────────────────────────┘
                                           POST /brain/chat/completions ◀── provider asks for a reply
                                           your brain(ctx) streams tokens ──▶ avatar speaks
failover / end / heartbeat ── HTTP ──────▶ stops old provider session, returns next grant
```

## Quick start

### 1. Server

```python
import os
from fastapi import FastAPI
from ixylor_persona import BrainContext, PersonaServer


async def brain(ctx: BrainContext):
    # ctx.messages is the SDK-owned history including the new user turn.
    async for token in my_llm.stream(system=ctx.persona.prompt, messages=ctx.messages):
        if ctx.cancelled.is_set():
            break
        yield token


server = PersonaServer(
    personas="./personas",
    brain=brain,
    public_base_url=os.environ["PERSONA_PUBLIC_BASE_URL"],
    anam_api_key=os.environ["ANAM_API_KEY"],
    tavus_api_key=os.environ["TAVUS_API_KEY"],
    brain_secret=os.environ["PERSONA_BRAIN_SECRET"],
    tavus_callback_secret=os.environ["PERSONA_TAVUS_CALLBACK_SECRET"],
    anam_llm_id=os.environ["ANAM_LLM_ID"],
)
app = FastAPI(lifespan=server.lifespan)  # runs the watchdog, sweeper and shutdown drain
app.include_router(server.router, prefix="/persona")
```

### 2. Persona (`personas/coach.yaml`)

```yaml
name: coach
prompt: You are a calm, concise sales coach.
greeting: Hi, I'm your coach. What are we practising today?
failover:
  order: [anam, tavus]
input:
  mode: push_to_talk # or hands_free
max_session_seconds: 900
providers:
  anam:
    avatar_id: '<anam-avatar-id>'
    voice_id: '<anam-voice-id>'
  tavus:
    face_id: '<tavus-face-id>'
    tts: { engine: cartesia, external_voice_id: '<cartesia-voice-id>' }
```

### 3. Register provider resources (once per public URL)

```sh
ixylor-persona setup --personas ./personas --public-base-url https://your-public-url --dry-run
ixylor-persona setup --personas ./personas --public-base-url https://your-public-url
```

Save the printed `ANAM_LLM_ID` in your environment and each Tavus `pal_id` in its persona file. Providers call your
brain endpoint over the internet, so in development expose the server with a tunnel and re-run
`setup --replace` whenever the URL or the brain secret changes (without it, existing resources are kept).

### 4. Browser

```tsx
import { PersonaProvider, PersonaRoom } from '@ixylor/persona-react';
import '@ixylor/persona-react/styles.css';

export function Coach() {
  return (
    <PersonaProvider baseUrl="/persona">
      <PersonaRoom persona="coach" onTranscript={(turn) => console.log(turn.role, turn.text)} />
    </PersonaProvider>
  );
}
```

Not using React? `@ixylor/persona` exposes the same features through `PersonaClient` and `PersonaSession`; see its
[npm page](https://www.npmjs.com/package/@ixylor/persona).

## Configuration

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
Application hooks run in the background with a 10 s limit; a hook that raises or hangs is logged and never affects
sessions or cleanup.

**Concurrency.** `max_concurrent_sessions` is this SDK's own budget; it counts every provider attempt that may still
be billed. Provider plans have their own account-wide limits, shared with every other app on the same key: Anam
publishes 1 / 1 / 3 / 5 / 10 concurrent sessions (Free / Starter / Explorer / Growth / Professional), Tavus 1 / 3 / 10
(Free / Starter / Growth). Keep the SDK budget at or below what your plans leave free; a provider at its limit
answers with a concurrency error and the SDK fails over.

**Data retention (Anam).** Every Anam session token sets `sessionOptions.dataRetention` explicitly. Video recording
is off by default; transcripts are kept by default because the server fetches Anam's transcript after each stop
to reconcile it. Change either per persona:

```yaml
providers:
  anam:
    data_retention: { recording: false, transcripts: true }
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

```sh
ixylor-persona status            # open sessions created by this SDK, per provider
ixylor-persona kill-all          # list them
ixylor-persona kill-all --yes    # end them
```

## Run the demo locally

The examples run fully offline with fake providers, so you can try the room without keys or cost:

```sh
npm install
npm run build          # builds @ixylor/persona and @ixylor/persona-react for the example
cd examples/fastapi-server
PERSONA_MODE=fake uv run --project ../../packages/python uvicorn app:app --port 8000
```

```sh
npm run dev -w ixylor-persona-example-nextjs
```

Open <http://localhost:3000>. The room supports push to talk, interruption, manual switching and simulated
failover. For a real session, fill in `.env` from `.env.example` (including `TAVUS_PAL_ID` and
`PERSONA_DEMO_ACCESS_KEY`), run `ixylor-persona setup`, then start the server with `PERSONA_MODE=real`. The page
asks for the access key; the example allows one session at a time, five session starts per minute per address and
a five-minute cap.

## Development

```sh
# Python (from packages/python)
uv run pytest -q --cov=ixylor_persona --cov-branch --cov-fail-under=95
uv run ruff check . && uv run ruff format --check . && uv run mypy

# JavaScript (from the repo root)
npm run build && npm run lint && npm run typecheck && npm run test:coverage && npm run e2e
```

Provider calls are mocked in every test; nothing in the test suites talks to Anam or Tavus.

## Releases

See [GitHub Releases](https://github.com/ixylor/persona/releases) for changes in each version.

## License

[MIT](LICENSE) © Vikas Patel
