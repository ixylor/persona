# FastAPI persona example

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

The demo persona lives in `personas/demo.json`. Register its provider resources using the same public
URL as in `.env`.

```sh
dotenv run -- ixylor-persona setup --personas ./personas --public-base-url https://your-tunnel.example.com
```

Copy the printed `ANAM_LLM_ID` and Tavus `PAL_ID` into `.env` as `ANAM_LLM_ID` and `TAVUS_PAL_ID`.
Run setup again with `--replace` if the URL or brain secret changes.

```sh
PERSONA_MODE=real uvicorn app:app --port 8000
```

In PowerShell, set `$env:PERSONA_MODE = 'real'` before running `uvicorn app:app --port 8000`.
Start the Next.js example and enter your `PERSONA_DEMO_ACCESS_KEY` in the room.

The example allows one active session, up to five session starts per minute per address, and caps
each session at 300 seconds. After a session, check the active counts or list individual sessions.

```sh
dotenv run -- ixylor-persona status
dotenv run -- ixylor-persona list
```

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

## Contributors (in this repo)

From this directory, start the server with the local SDK.

```sh
uv run --project ../../packages/python uvicorn app:app --port 8000
```

`PERSONA_MODE=fake` is used by the repo's end-to-end tests.
