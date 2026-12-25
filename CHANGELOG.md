# Changelog

## 0.4.6 — 2026-12-25

Applications on 0.4.5 can upgrade without code changes. With one server and the store in memory nothing changes.

### Node.js server

- New package `@ixylor/persona-server`: the server SDK for Node.js, written in TypeScript. It has the routes, persona files, limits, built-in LLMs and commands of the Python package, and works with Express, Fastify, Next.js and plain Node.js. The browser packages work with it unchanged. See [Node.js server](https://ixylor-persona.vercel.app/docs/nodejs).
- The guides show every server example in Python and in Node.js.

### Several servers

- New `RedisStore` in `ixylor_persona.redis` (install `ixylor-persona[redis]`): run calls on several workers or containers. Any request may reach any server. See [Several servers](https://ixylor-persona.vercel.app/docs/several-servers).
- `max_concurrent_sessions` and `max_sessions_per_user` then count the calls of all servers.
- Calls move to another server when theirs is restarted or crashes, so a deployment no longer ends them.
- A loud warning, `cluster.no_shared_store`, when several servers run without a shared store.
- This is for the Python package. The Node.js server runs as one process for now.

### Fixes in the Python package

- An LLM adapter of your own that raises any error, or ends without `Finished`, no longer leaves the user without an answer: the next LLM is asked.
- What the avatar already said is kept when a reply breaks off and the user speaks while it is being saved.
- A `FallbackBrain` passed as `brain=` closes its LLM clients at shutdown.
- `AzureOpenAIBrain(max_tokens=...)` is sent as `max_completion_tokens`, which current models need.
- A Tavus transcript entry without text is left out. It was stored as the word "None".
- An invalid persona is reported without the text of its prompt.
- A public URL that ends in `?` or `#` is refused.

## 0.4.5 — 2026-12-24

Applications on 0.4.4 can upgrade without code changes, and 0.4.4 browsers and servers work with 0.4.5 ones. Rejoining and the new server-driven features use 0.4.5 on both sides.

### Network and session events

- A user connection drop waits and rejoins the current provider. An unclear media failure gets one same-provider restart before switching. A server outage can leave the avatar playing.
- The watchdog requests a stop, then holds the call and its budget place for `reconnect_seconds` (60 by default) for browsers that can rejoin. Each call keeps its original deadline.
- Server hooks add `live`, `network_lost`, `network_back` and `ending_soon`, plus details on `failover` and `ended`. Set a persona's `ending_soon_seconds` to enable the warning.
- The browser adds `network` and `ending_soon`. React adds `onNetwork`, `onEndingSoon` and labels for the notices.

### Idle detection

- New `idle` on a persona, off by default. With `idle=True` your application hears `idle` after 180 seconds in which nobody spoke, and the call ends after 120 more. `IdleSettings` changes both times, and `end_after_seconds=None` only reports. See [End quiet calls](https://ixylor-persona.vercel.app/docs/cost-safety#end-quiet-calls).
- `on_session_event` receives `idle`, with the time left in `event.ends_in_seconds`, and `active` when somebody speaks again. Events are still plain strings.
- `event.reason` says why a call `ended`, for example `idle_timeout`, `deadline` or `heartbeat_lost`.
- The browser session has an `idle` event, `PersonaRoom` and `usePersonaSession` have `onIdle`, and the room shows a notice before a quiet call ends.
- With `idle` on, Anam's own silence limit and its prompts to a quiet user are switched off unless you set `silence_before_session_end_seconds` or `silence_before_skip_turn_seconds`.

### Words for the avatar

- New `session.say(text)`, `say` in `usePersonaSession` and `await server.say(session_id, text)`: the avatar says exactly these words, without asking the LLM. See [Have the avatar say something](https://ixylor-persona.vercel.app/docs/browser-client#have-the-avatar-say-something).
- The words are part of the transcript, the stored history and `on_transcript`, with the new field `said_by`.
- A custom browser adapter needs the new optional method `say` for this.
- Custom session stores have to keep the new fields of `Session` and `TranscriptTurn`.

### Fixes

- A call survives a closed laptop, a lost answer, requests that hang and a provider that answers with a server error.
- After five rejoins in one call, the next drop moves to the next provider if there is one.
- A manual switch whose answer is lost is asked for again instead of ending the call.
- A microphone that ended, for example after sleep or when a headset was unplugged, is opened again. The browser reports `microphone_lost` when none is left.
- **Fixed:** Anam's own message "User has been silent for 19 seconds" no longer reaches `on_transcript` as something the user said. The LLM still gets it, and the stored turn has `said_by="provider"`. Set `silence_before_skip_turn_seconds=0` to switch these messages off.
- **Fixed:** a provider account without credit counts as down, so the call goes to the next provider. The log says why a provider start failed, with its HTTP status.

### Install

- The SDK accepts older versions of its dependencies: `openai` from 2.26, `google-genai` from 1.67 and `pyyaml` from 6.0.3. It installs next to LangChain packages that do not allow the newest ones yet.

### Avatar

- New `AnamSettings.director_notes` for Cara 4 avatars: a ready-made style, or your own description, and how expressive the avatar is. See [How the avatar acts](https://ixylor-persona.vercel.app/docs/personas#how-the-avatar-acts).

## 0.4.4 — 2026-12-24

Applications on 0.4.3 can upgrade without code changes, and 0.4.3 browsers and servers work with 0.4.4 ones.

### Language

- New `language` on a persona, for example `language="es"`: the whole call is in that language. The LLM is told to speak it in every turn, also after a provider switch or LLM fallback. The greeting is translated by a built-in LLM, and Anam and Tavus listen for it. See [Language](https://ixylor-persona.vercel.app/docs/personas#language).
- New `language_instruction` replaces the text added to the prompt, or turns it off with `""`.
- The line spoken when every LLM fails is translated too.
- A custom brain function reads `ctx.persona.language`. The instruction is already in `ctx.persona.prompt`.
- `AnamSettings.language` works as before and wins for Anam's speech recognition.
- Without `language` nothing changes. A persona file that already had an unused `language` key now uses it.
- With a language other than English, Anam waits 2 seconds instead of 5 for more speech in hands-free mode, close to its own defaults. `voice_detection` changes it.

### Fixes

- **Fixed:** the room no longer shows an empty "Avatar:" line, for example after switching to Tavus.
- New docs: a second deployment on the same provider account, tests without keys, and local and real mode in one app.

## 0.4.3 — 2026-12-24

Applications on 0.4.2 can upgrade without code changes, and 0.4.2 browsers and servers work with 0.4.3 ones.

**Upgrade if you use Tavus:** in 0.4.2 a Tavus call without a chosen camera could not connect.

### Conversations

- **Fixed:** `on_transcript` no longer misses what the user said when the answer is interrupted, never starts, or the connection drops. In hands-free mode this was new in 0.4.2.
- Turns of a call reach `on_transcript` one at a time and in order. `on_session_event` reports `ended` after the last turn. A slow or stuck callback no longer loses the turn after it.
- **Changed:** a user turn is sent as soon as it is stored, before its answer is generated. Until now both were sent together after the answer.
- What the avatar already said is kept, marked as interrupted, also when a brain ignores the cancellation.
- **Fixed:** in push to talk, Anam sometimes stayed silent after a turn, because it asks for one answer several times and speaks only the last. Every request of one turn now gets the answer, and a new hold never gets the previous one.
- **Fixed:** a very short push-to-talk answer such as "Yes" could be lost when its text arrived late.
- Anam's `**Inaudible**` marks are removed from what the user said. In hands-free mode a turn that holds nothing else still reaches your brain, so it can ask the user to repeat.
- **Fixed:** an answer cut off while your brain ignores or hides the cancellation is stored as interrupted, also when the call ends or switches provider. A finished answer is no longer lost when the user speaks while it is being saved.
- In push to talk, a turn whose request arrives after the user began to speak again is recorded but not answered.
- A callback that ignores its cancellation no longer blocks later callbacks or shutdown.
- Shutdown waits up to 5 seconds for callbacks and logs `hook.abandoned` with the number it had to drop.

### LLMs

- **Fixed:** one refused or filtered message no longer silences the only or last LLM for the rest of the call.
- **Fixed:** Gemini `-latest` model names returned 404.
- `AnthropicBrain` allows 4,096 output tokens by default instead of 1,024, so thinking no longer cuts answers off. Pass `max_tokens` to change it.

### Reliability

- **Fixed:** when a provider cannot be reached, ending the call no longer delays stopping the other one. Before, the running call could go on and cost money.
- "Switch provider" in the last 30 seconds is refused and leaves the call running.
- `on_session_event` reports `ended` once the session store works again, if it failed when the call ended.
- **Fixed:** Tavus calls connect again without a chosen camera (broken in 0.4.2).
- A user can start again right after a very short or cancelled Anam call when `max_sessions_per_user` is set.
- When the time limit is reached, the call ends normally instead of showing a failover error.
- With `ANAM_API_KEY_ID` set, an unused call is given up early only after Anam has listed a call for that key.
- An Anam call the browser never opened frees its place in the budgets after three to four minutes instead of up to the full session limit.
- A provider switch waits at most 5 seconds for an unreachable old provider, and a slow switch no longer counts as a lost browser.
- Push to talk: a provider that drops a request and repeats it gets the answer, once, instead of silence.
- Shutdown cancels all answers together, so slow ones do not keep provider calls from being stopped.
- Ending a call stops the provider even when the session store fails.

### Control over running calls

- New `await server.list_sessions()` and `await server.end_session(session_id)`: see which calls are open and end one from your own server code.

### Try it without keys

- New local mode: `local_persona_server` in `ixylor_persona.local` and `localAdapters` in `@ixylor/persona/local` run a whole call on your computer with no provider and no cost. See [Try it without keys](https://ixylor-persona.vercel.app/docs/local-mode).

### Security

- The quick start's demo key check refuses everyone when no key is set. If you copied it from 0.4.2 docs, add `not expected or` to the check.
- One user message is cut at 16,000 characters. Malformed `/end` requests get `401` instead of `500`. Provider settings no longer show secrets when printed.

### Room

- **Fixed:** with push to talk, Space talks right after Start and does not press End, Cancel or the mode button, also while the provider is switched.
- Microphones and cameras show their names as soon as permission is given, and "Default" can be chosen again during a call.
- `onEnd` runs once, also when the server confirms the end late.

### Other

- The CLI accepts `export NAME=value` lines in `.env` files.
- The room shows "Switch provider" only when the call has another provider to switch to.
- `ixylor-persona setup --dry-run` works without provider keys.
- New docs page on saving and continuing conversations in your application. The quick start works from an empty folder.

## 0.4.2 — 2026-12-24

Fixes only. Applications on 0.4.1 can upgrade without code changes, and 0.4.1 browsers and servers work with 0.4.2 ones.

### Cost and cleanup

- A Tavus stop counts as confirmed only when Tavus says the conversation has ended. Any other refusal stays pending and is retried.
- A delayed failover request can no longer replace a newer provider attempt. The browser sends `expected_attempt`, and the server answers `409 stale_attempt`.
- Closing the page straight after End still ends the session on the server. The browser also stops at the session limit, and when the server reports that the session is over.
- Provider listings that are incomplete are reported instead of looking complete. `status`, `list` and `kill-all` exit with 2.
- Slow provider listings no longer delay heartbeat and time-limit checks.

### Conversation

- No reply starts after a session ended or moved to another provider.
- A push-to-talk turn committed for one provider can no longer trigger a reply on another.
- A new hands-free turn cuts off an older answer. What the avatar already said stays in the history, marked as interrupted.
- Turns that could not be sent no longer appear as delivered, and the room tells the user.
- Browser transcripts can no longer push the conversation out of the stored history.

### Privacy and security

- Camera Off stops every camera track and cancels a pending camera request. Adapters never receive the camera through the microphone stream.
- Request bodies are size-limited before they are parsed (`413 request_too_large`).
- `GET /sessions/{sid}` returns only the documented attempt fields.
- New startup warning when a mixed persona would send its SDK prompt to a provider-hosted Anam persona, and a warning when a per-user limit has no `user_id` to work with.
- The FastAPI example uses paid models in fake mode only when you ask for it, and then requires an access key.

### Browser and React

- A manual switch that the server declines keeps the current call running.
- Connecting twice starts one provider. A failed End no longer blocks the next call.
- The room has Cancel while connecting, a device menu during the call, and shows whether the avatar receives the camera.
- The dark theme meets AA contrast. New `--psdk-accent-fg` variable.
- An error thrown by your callback no longer interrupts the session.

### Python

- Works with FastAPI 0.136.3 and later (was 0.168.3).
- New `Persona.effective_camera`, and `ixylor-persona check --verify-brain-secret`.
- The LLM circuit breaker sends one trial request after a pause instead of all of them.
- Tavus webhooks that arrive early or fail halfway are retried without duplicating turns.

## 0.4.1 — 2026-12-21

- Keep a healthy primary when a fallback's pre-flight is temporarily unavailable. Validation reports a warning and excludes the fallback for that session. Definite configuration errors still prevent startup.
- Prepare and verify the browser microphone before any session is created. Direct grant flows use `prepareMicrophone()` before the customer endpoint; missing preparation ends the grant with its capability. React shows `Allow microphone` before calling the endpoint. Active sessions continue heartbeating during adapter startup.
- Reject an explicit Tavus PAL combined with runtime voice, perception or turn-taking overrides in code. Existing persona files continue to load with a warning.
- Continue Tavus runtime PAL discovery and creation in one bounded background task per configuration. Later requests can use the result after an earlier timeout.
- Support provider-hosted LLMs with Anam LLMs, saved Anam personas and Tavus PALs, including mixed SDK and provider brain modes across failover. Provider-only deployments can skip CLI setup and the public brain URL.
- Document one-time deployment setup and runtime persona configuration. Add app integrations and API references to the three package READMEs.

### Camera

- New per-persona `camera`: `"off"` (default), `"optional"` or `"required"`, set with `build_persona(camera=...)` or `input.camera` in a persona file. `camera_to_provider=True` still works as a deprecated alias for `"optional"`.
- `"optional"` and `"required"` need Tavus with perception, either runtime `perception` or an explicit PAL whose perception layer is on (pre-flight reads the PAL). `"required"` is only valid when every provider in the order accepts the camera; Anam does not.
- `Persona.camera`, `ValidationReport.camera` and the grant's `client_config.camera` expose the requirement, so your endpoint can tell the frontend before creating a session.

### Pre-flight and errors

- A rejected key or ID now blocks the start on every provider, primary or fallback. Only timeouts, network errors, 408, 429 and 5xx let a fallback be skipped. New codes: `anam_unauthorized`, `tavus_unauthorized`, `<provider>_<kind>_invalid` and `tavus_pal_camera_unavailable`. A primary 401 is now `<provider>_unauthorized` (422) instead of `preflight_unavailable` (503).
- The shared runtime PAL task classifies failures the same way for every concurrent caller.
- Runtime PAL prerequisites (public HTTPS URL, secrets, private voice key) are checked locally before any provider call, even with `check="none"`.
- With `check="strict"`, the brain probe runs only when a remaining provider uses the SDK brain.
- Invalid `AnamSettings`, `TavusSettings` and `TavusVoice` raise `PersonaConfigError`, never a raw validation error.
- SDK routes answer invalid requests with a bounded `422 {"detail": {"error": "invalid_request", "message", "field"}}` and never echo the input. The endpoint examples show the same handler.

### Provider-hosted brains

- **Changed:** a saved Anam persona keeps its own prompt; the persona `prompt` is no longer sent to it. Use `AnamSettings(prompt_override=...)` to send one to a provider-hosted Anam LLM.
- Grants include `client_config.brain_mode` (`"sdk"` or `"provider"`) for each attempt.
- Hosted Tavus conversations receive only the ownership marker, without the SDK brain's placeholder instructions.
- After failover to a saved Anam persona, its saved greeting is suppressed.
- `PERSONA_BRAIN_ORDER` is honoured when the server default is provider mode, for mixed deployments.
- An empty `prompt` is accepted again with a custom brain function.

### Browser and React

- Camera joins the pre-flight: new `prepareCamera()` / `releaseCamera()` and `connect({ camera })`. With `"required"`, microphone and camera are both granted before your endpoint creates the session; a refusal means no session. A grant that requires the camera without a prepared one fails with `camera_not_ready` and is ended. New errors `camera_not_found` and `camera_in_use`.
- **Changed:** `PersonaRoom` takes `camera="off" | "optional" | "required"` (default `"off"`) and hides camera controls unless the camera is enabled. On an `"off"` attempt, `setCameraEnabled(true)` returns `{ supported: false }` and opens nothing.
- With a provider-hosted LLM (`brain_mode: "provider"`), push-to-talk only mutes and unmutes the microphone, and the avatar may reply on pauses. `session.getBrainMode()` and React `brainMode` expose the mode.
- A different grant passed while a connect is in flight is rejected with `connect_in_progress` and its session is ended.
- A failed or aborted connect releases the microphone and camera it prepared, but never tracks a newer attempt is using.
- The microphone level meter works on the retry screen.
- The npm packages ship their own README instead of the repository README.

### Shared-account safety

- `setup --replace` refuses to change any LLM or PAL that a persona marks as provider-hosted, before any provider request.
- Anam sessions labelled as provider-hosted are treated as SDK-owned only with a valid session and attempt key.

## 0.4.0 — 2026-12-20

- Verify that existing provider resources point to this deployment's brain. Pre-flight provisions and verifies the effective Tavus runtime PAL before starting either provider and keeps it fixed for the session.
- Keep ambiguous Tavus starts reserved until cleanup settles, including decoding failures and disconnects. Compensate any started conversation if saving its grant fails. Store TTL evicts only settled, ended sessions.
- Revalidate persona snapshots at both start entry points. Public settings constructors and PAL cache failures return sanitized SDK errors. Brain readiness checks each configured entry and strict probes include a user message.
- Require the current grant contract on customer connections. Pass the chosen input mode to the customer callback and start push-to-talk sessions muted on both providers.

- Build validated runtime personas with `build_persona`, create sessions from your own endpoint with `create_session`, and validate drafts with `validate_persona`. Grants serialize as browser-safe JSON and failures include typed codes and HTTP statuses.
- Pre-flight checks the whole provider order and brain before billable startup. Strict mode also tests the Tavus face and PAL for free and probes the primary LLM.
- Connect using a customer grant or fetch one after microphone permission with `createSession`. React clears the previous session ID on reconnect.
- Setup verifies ownership before replacing resources, rejects conflicting PAL settings, redacts nested credentials and supports Anam-only previews. `check` shares server config validation.
- Cancelling runtime PAL provisioning releases the conversation reservation. Tavus checks HTTPS before registration, uses the absolute deadline before conversation creation and passes the remaining start budget to the browser.
- Setup registers one Anam LLM and one Tavus PAL per deployment. `TAVUS_PAL_ID` supplies the default, explicit PAL IDs take precedence, and Tavus voice, perception and turn-taking variants are provisioned on demand with a bounded, optionally persistent cache.
- Runtime Tavus PALs are reused by exact SDK-generated name after restarts. The 128-entry cache evicts the least recently used ID when full, leaving existing PALs untouched.
- Setup waits for public DNS and HTTPS health before registering and reports masked provider error bodies with the operation, resource and HTTP status. `ixylor-persona check` validates the deployment without opening a room, and `--brain` probes the primary built-in model once.
- The browser exposes the read-only `session.id`, and `usePersonaSession()` exposes `sessionId`. The docs now cover runtime choices, `ctx.auth`, the harmless Vite directive warning and the required Azure API version variable.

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
