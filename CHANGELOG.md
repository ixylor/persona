# Changelog

## 0.3.1 — 2026-12-20

A patch release that fixes the browser client and hardens cost safety. Upgrade all three packages together.

### Browser (`@ixylor/persona`, `@ixylor/persona-react`)

- **Fixed:** browser calls failed with `Illegal invocation` unless a custom `fetch` was passed, so `<PersonaProvider baseUrl="/persona">` could not start a session. The default `fetch` now works.
- **Fixed:** `PersonaProvider` ended the live call when an inline `clientOptions` object (for example `clientOptions={{ headers: ... }}`) changed identity on re-render. The client is now kept; `headers` and `fetch` are read from the latest props on every request.
- On insecure origins (plain `http://` other than localhost) and browsers without media support, `connect()` rejects with the new `media_unsupported` code instead of crashing the room.
- Only one `connect()` runs at a time: a second call while one is in progress returns the same promise. An aborted connect frees the slot immediately.
- Device-change subscriptions survive React StrictMode re-mounts.
- Tavus: only `NotAllowedError` is reported as autoplay blocked; other playback errors are logged and the session waits for the first frame.
- `PersonaRoom` accessibility: the transcript live region announces only finished turns (partial captions stay visible but are not announced), the video container is a named region, focus moves to the next control when Start or End disappears, errors show a readable message (the code is in `data-code`), and the connecting timer restarts at 0 for each session.
- Both packages declare `engines.node >= 18`.

### Server (`ixylor-persona`)

- Session creation requires the FastAPI lifespan. If the SDK's watchdog loops are not running, `POST /sessions` returns `503 server_not_started` and logs an error once. The initial orphan sweep times out after 30 seconds so startup can continue.
- Request limits: session metadata up to 8 KiB of compact UTF-8 JSON; transcript requests up to 50 turns of 4,000 characters each; `InMemoryStore` keeps the latest 500 turns; Tavus webhook bodies over 256 KiB return HTTP 413.
- New `max_switches_per_session` (default 3) limits manual provider switches (`429 switch_limit_reached`). New optional `max_sessions_per_user` limits concurrent sessions per string `user_id` returned by `authorize` (`429 user_session_limit`). `authorize` times out after 10 seconds (`503 authorize_timeout`).
- The orphan sweeper only stops untracked SDK sessions older than the global session cap plus two minutes, so one deployment can never stop another deployment's live session on shared keys.
- Non-ASCII bearer credentials on the brain route return 401 instead of 500. Anam ownership lookups are shared for two seconds per session.
- Graceful shutdown cancels pending Anam transcript fetches before closing clients, and closes the built-in Anthropic, Google and Azure clients (and custom brains that provide `aclose()`).
- CLI: loads `.env` from the current directory automatically and accepts `--env-file PATH`. `status`, `list` and `kill-all` say which providers were skipped and exit with code 2 when no provider key is set, instead of reporting zero sessions. Live `setup` names any missing environment variables before contacting providers.

### Docs

- Quick start reordered so `ixylor-persona setup` runs before the server reads `ANAM_LLM_ID`; transcript example logs only final turns.
- Documented that rate limiting session creation per user or IP is the integrator's job, how to compose the SDK lifespan with your own, and what happens to live sessions after a hard crash.
