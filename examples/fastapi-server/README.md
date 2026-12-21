# FastAPI persona example

## How configuration works

- **One-time setup per deployment uses env and the CLI.** This demo uses the SDK brain. Put provider keys, the public HTTPS URL and secrets in env, run `ixylor-persona setup`, and save the resulting `ANAM_LLM_ID` and `TAVUS_PAL_ID`. Verify with `ixylor-persona check` and repeat setup with `--replace` only if the public URL changes. Provider-hosted apps skip setup and pass their provider LLM, persona or PAL IDs in code.
- **Everything else uses code at runtime.** Configure the server through `PersonaServer(...)` or `PersonaServer.from_env()` and choose a brain function or `brains=` and `brain_order`. In your Start endpoint, use `build_persona(...)` and `create_session(...)` with prompt, avatar, face, voice, provider order, greeting and limits from app data. The static persona file here is an optional demo preset.

[How configuration works](https://ixylor-persona.vercel.app/docs/quick-start#how-configuration-works) · [Provider-hosted setup](https://ixylor-persona.vercel.app/docs/provider-setup#b-the-providers-own-llm)

## Run the demo

Copy this directory and run these commands from the copy with Python 3.11 or newer.

```sh
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

In PowerShell, activate with `.venv\Scripts\Activate.ps1`. You can also install with
`uv pip install -r requirements.txt`.

Open a tunnel to port 8000 and put its public HTTPS URL in a `.env` file next to `app.py`.
Fill in your provider API keys and generate separate secrets for the brain endpoint, Tavus callbacks,
and access to the demo room.

```dotenv
ANAM_API_KEY=
TAVUS_API_KEY=
PERSONA_BRAIN_SECRET=
PERSONA_TAVUS_CALLBACK_SECRET=
PERSONA_DEMO_ACCESS_KEY=
PERSONA_PUBLIC_BASE_URL=https://your-tunnel.example.com
ANAM_LLM_ID=
TAVUS_PAL_ID=
```

The demo uses the static persona in `personas/demo.json`. With the SDK from this checkout, start the
app in fake mode so the tunnel can reach `/persona/health` before provider registration. Use
`PERSONA_MODE=fake uv run --project ../../packages/python uvicorn app:app --port 8000` from this folder.
In PowerShell, set `$env:PERSONA_MODE = 'fake'` before running `uv run`. Keep that server running while
you register resources with the same HTTPS URL in a second terminal. The published SDK in
`requirements.txt` uses its original setup workflow, which can register before the app starts.

```sh
ixylor-persona setup --personas ./personas --public-base-url https://your-tunnel.example.com
```

Copy the printed `ANAM_LLM_ID` and `TAVUS_PAL_ID` into `.env`. If your pinned standalone CLI prints
`demo PAL_ID`, save its value as `TAVUS_PAL_ID`. Run setup again with `--replace` if the public URL changes. Stop the fake server and start in real mode. With the current SDK, run
`ixylor-persona check` after restarting to verify health and brain authentication.

```sh
uvicorn app:app --port 8000
```

The example defaults to real mode. Start the Next.js example and enter your `PERSONA_DEMO_ACCESS_KEY` in the room.

For browser-selected settings, see [Runtime personas](https://ixylor-persona.vercel.app/docs/runtime-personas).

The example allows one active session, up to five session starts per minute per address, and caps
each session at 300 seconds. After a session, check the active counts or list individual sessions.

```sh
ixylor-persona status
ixylor-persona list
```

The browser first prepares a working microphone, then calls the Start endpoint for a grant, then connects. A denied microphone permission never reaches the endpoint. When your app fetches a grant directly, call `client.prepareMicrophone()` before the fetch, then `client.connect({ grant })`.

This example starts a named persona through the SDK route. Both start paths run ID pre-flight
before creating provider credentials. For an application-owned endpoint, use the
[runtime persona flow](https://ixylor-persona.vercel.app/docs/runtime-personas).

## Choose a brain

Leave `PERSONA_BRAIN_ORDER` unset for the local `PERSONA_BRAIN=demo` response in
`brains.py`. To use built-in models, set the order and credentials in the server's
`.env`. For example, try Anthropic first and Google second.

```dotenv
PERSONA_BRAIN_ORDER=anthropic,google
ANTHROPIC_API_KEY=
PERSONA_GOOGLE_MODEL=
GEMINI_API_KEY=
```

Fill in both keys and the Google model name. The order takes precedence over
`PERSONA_BRAIN`. Even with fake avatars, configured models receive the conversation
and can incur charges. Set `PERSONA_BRAIN_EXHAUSTED_LINE=` for silence on exhaustion.
The requirements file includes all three SDK extras. For Azure, add `azure` to the
order and set `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`,
`AZURE_OPENAI_API_VERSION` and `AZURE_OPENAI_API_KEY`.

## Local checkout

See [Contributing](../../CONTRIBUTING.md) for running the examples against local packages and tests.
