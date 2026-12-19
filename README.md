# Ixylor Persona

Real-time AI avatar personas on **Anam** (primary) and **Tavus** (fallback) with **your own LLM**,
automatic + manual failover, and a ready-made React room UI.

- `packages/python` — `ixylor-persona` (FastAPI server SDK)
- `packages/client` — `@ixylor/persona` (browser core)
- `packages/react` — `@ixylor/persona-react` (hooks + `<PersonaRoom/>`)

Status: in development.

## Quick start

Run the offline example in two terminals:

```powershell
cd examples/fastapi-server
$env:PERSONA_MODE='fake'
uv run --offline --cache-dir ../../packages/python/.uv-cache --project ../../packages/python uvicorn app:app --port 8000
```

```powershell
npm run dev -w ixylor-persona-example-nextjs
```

Open <http://localhost:3000>. The fake mode needs no provider keys. The room supports interruption, push to talk, manual switching, and simulated automatic failover. For a real session, set the variables from `.env.example`, run `ixylor-persona setup --personas examples/fastapi-server/personas --public-base-url <https-url>`, then start the server with `PERSONA_MODE=real`; real mode has a one-session, five-minute cost cap.

License: MIT
