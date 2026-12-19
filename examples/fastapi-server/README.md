# FastAPI persona example

From this directory, run fake mode without keys:

```powershell
$env:PERSONA_MODE='fake'
uv run --project ../../packages/python uvicorn app:app --port 8000
```

For a real session, expose port 8000 with a tunnel and set `PERSONA_PUBLIC_BASE_URL` to its HTTPS URL. In the
repo-root `.env` set `ANAM_API_KEY`, `TAVUS_API_KEY`, `PERSONA_BRAIN_SECRET`, `PERSONA_TAVUS_CALLBACK_SECRET` and
`PERSONA_DEMO_ACCESS_KEY` (the key the demo page must send). Then run
`ixylor-persona setup --personas examples/fastapi-server/personas --public-base-url <tunnel-url>` and save the
printed `ANAM_LLM_ID` and Tavus PAL id as `ANAM_LLM_ID` and `TAVUS_PAL_ID` (pass `--replace` after the URL or the
brain secret changes). Set `PERSONA_MODE=real` and start the server as above.

Real mode allows one active session, five session starts per minute per address, and ends each session after 300
seconds. After a real session run `ixylor-persona status`.

`brains.py:get_brain` is the plug-in point for your own OpenAI-compatible or Azure OpenAI brain.
