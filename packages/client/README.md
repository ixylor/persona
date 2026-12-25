# @ixylor/persona

`@ixylor/persona` is the framework-agnostic browser SDK for Anam and Tavus avatar sessions, media, transcripts and failover.

```sh
npm install @ixylor/persona
```

Use it with the [Python server SDK](https://pypi.org/project/ixylor-persona/) to obtain session grants. Add [`@ixylor/persona-react`](https://www.npmjs.com/package/@ixylor/persona-react) if you want React hooks or a ready-made room.

## Backend setup

Use the FastAPI SDK to create grants. Deployment setup uses environment variables and the CLI once for the SDK brain, or provider keys and hosted resource IDs for the provider's own LLM. Your FastAPI endpoint builds each persona at runtime from app data. Both modes return the same grant.

[Python setup guide](https://github.com/ixylor/persona/tree/main/packages/python#how-configuration-works) · [Quick start](https://ixylor-persona.vercel.app/docs/quick-start#how-configuration-works)

## Connect in your app

This module expects a Start button, an End button and a video container with IDs `start`, `end` and `avatar`. Pass the application access token obtained through your existing sign-in to `mountAvatar`. Point `baseUrl` at the SDK router and post to your own authenticated endpoint.

```ts
import { PersonaClient, type PersonaSession } from '@ixylor/persona';

export function mountAvatar(appToken: string) {
  const client = new PersonaClient({ baseUrl: '/persona' });
  const start = document.querySelector<HTMLButtonElement>('#start');
  const end = document.querySelector<HTMLButtonElement>('#end');
  const container = document.querySelector<HTMLElement>('#avatar');
  if (!start || !end || !container) throw new Error('Missing avatar controls');

  let session: PersonaSession | undefined;
  end.disabled = true;

  start.onclick = async () => {
    start.disabled = true;
    session = undefined;
    try {
      await client.prepareMicrophone();
      const response = await fetch('/api/avatar/start', {
        method: 'POST',
        headers: { Authorization: `Bearer ${appToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input_mode: 'hands_free' }),
      });
      const grant: unknown = await response.json();
      session = await client.connect({
        grant,
        container,
        onSession(active) {
          active.on('state', (state) => {
            container.dataset.state = state;
          });
          active.on('transcript', (turn) => {
            container.dataset.lastSpeaker = turn.role;
          });
          active.on('error', (error) => {
            container.dataset.error = error.code;
          });
        },
      });
    } catch (error) {
      client.releaseMicrophone();
      container.dataset.error = error instanceof Error ? error.message : 'Could not connect';
    } finally {
      const state = session?.getState();
      const usable = state === 'live' || state === 'needs_user_gesture';
      end.disabled = !usable;
      start.disabled = usable;
    }
  };

  end.onclick = async () => {
    end.disabled = true;
    try {
      const result = await session?.end();
      container.dataset.stop = result?.stop ?? 'unknown';
    } catch (error) {
      container.dataset.stop = 'unknown';
      container.dataset.error = error instanceof Error ? error.message : 'Could not confirm End';
    } finally {
      session = undefined;
      start.disabled = false;
    }
  };
}
```

Use `createSession` for the usual Start flow. It prepares the microphone before the endpoint creates a grant, so nothing billable starts during the permission prompt. Supply the fetch promise directly to preserve HTTP status and error codes.

```ts
await client.connect({
  container,
  createSession: ({ inputMode }, signal) =>
    fetch('/api/avatar/start', {
      method: 'POST',
      signal,
      headers: { Authorization: `Bearer ${appToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input_mode: inputMode }),
    }),
});
```

The Start order is browser microphone pre-flight, your endpoint issuing a grant, then `connect({ grant })`. A direct grant without a prepared microphone rejects with `microphone_not_ready` and ends the grant with its capability token. Call `releaseMicrophone()` when cancelling before connection. `connect({ createSession })` and named personas run the same pre-flight automatically. Active sessions send heartbeats during adapter startup.

If a connect fails, the client releases the microphone and camera that connect prepared. It does not release them if a newer pre-flight or connect has already claimed them, so an aborted Start never stops the microphone of the retry that replaced it. While a connect is in flight, a call without a grant, or with the same grant, returns the same promise. A different grant rejects with `connect_in_progress`, and the client ends that grant's session with its own token.

Provider startup and failover can exhaust their options and return an `error`-state session from `connect()`. Check `getState()` for `live` or `needs_user_gesture` before enabling call controls. The client serializes startup calls and can return multiple sessions from successive connections. Those sessions share the client's device manager, so ending one can stop devices used by another.

Grant creation has a 30-second deadline. Forward the optional second `createSession` argument to fetch to cancel the request with the connection. A rejected manual switch leaves the current adapter running if the server declined the switch.

### Camera

The camera is part of the same pre-flight, before your endpoint creates the session. Each grant carries `client_config.camera`:

- `off`: the camera is never requested or sent. A prepared camera is stopped.
- `optional`: the session uses a camera the user turned on before joining, or starts without one. The user can turn it on later with `session.setCameraEnabled(true)`.
- `required`: a camera must be prepared before `connect`. Otherwise the client rejects with `camera_not_ready` before any provider starts and ends the grant.

Grants from older servers have no `camera` field. The client then uses `optional` when `camera_to_provider` is true and `off` when it is false.

```ts
const session = await client.connect({
  container,
  camera: 'required',
  createSession: ({ inputMode }, signal) =>
    fetch('/api/avatar/start', {
      method: 'POST',
      signal,
      headers: { Authorization: `Bearer ${appToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input_mode: inputMode }),
    }),
});
```

With `createSession` or `persona`, pass `camera: 'required'` to `connect`. The client asks for the camera together with the microphone, so if the user refuses either one, no session is created. Camera pre-flight rejects with `camera_permission_denied`, `camera_not_found`, `camera_in_use`, `media_unsupported` or `aborted`. Call `releaseCamera()` when the user cancels.

### Push to talk with a provider-hosted LLM

Each grant carries `client_config.brain_mode`: `sdk` (the default, also used when the field is absent) or `provider`. With the SDK brain, push to talk buffers what the user says while holding the key and sends it as one turn on release. The avatar waits for the release.

With a provider-hosted LLM (`brain_mode: "provider"`), push to talk only mutes and unmutes the microphone. The provider's LLM hears the speech directly, so the avatar may reply during a pause while the key is still held. Nothing is committed or sent again on release, and no `turn` events are emitted. `session.getBrainMode()` returns the mode of the current attempt. The mode can change on failover. If it changes during a hold, the hold is dropped (`turn` `discarded`), and the user presses again to speak to the new provider.

With an SDK brain, `committed` means the local adapter send completed. `accepted` means the SDK server accepted the commit request. Provider receipt is unconfirmed. The `metrics` event's `release_to_first_audio_ms` is an estimate based on its `source` speech-onset signal.

## API reference

<!-- BEGIN GENERATED TS API -->

### `new PersonaClient(options)` options

| Name               | Type                                            | Default           | Purpose                                                                         |
| ------------------ | ----------------------------------------------- | ----------------- | ------------------------------------------------------------------------------- |
| `baseUrl`          | `string`                                        | Required          | URL of the mounted SDK router, such as /persona.                                |
| `fetch`            | `typeof fetch`                                  | Browser fetch     | Custom fetch implementation.                                                    |
| `headers`          | `() => Record<string, string>`                  | Empty headers     | Computes app headers for SDK requests. Session routes use the grant capability. |
| `adapterFactories` | `Partial<Record<ProviderName, AdapterFactory>>` | Built-in adapters | Override the given provider factories.                                          |
| `clock`            | `Clock`                                         | Browser clock     | Supplies time and timers, useful for testing.                                   |
| `logger`           | `Logger`                                        | Default logger    | Custom client logger.                                                           |
| `debug`            | `boolean`                                       | false             | Enable debug output from the default logger.                                    |

### `client.connect(options)` options

| Name            | Type                                                       | Default               | Purpose                                                                                                                                                                     |
| --------------- | ---------------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `persona`       | `string`                                                   | undefined             | Registered persona name when using the SDK Start route.                                                                                                                     |
| `grant`         | `unknown`                                                  | undefined             | Grant fetched after microphone (and camera) pre-flight. Takes precedence over createSession.                                                                                |
| `createSession` | `(options: { inputMode?: InputMode }) => Promise<unknown>` | undefined             | Returns the endpoint Response or decoded JSON after microphone permission.                                                                                                  |
| `metadata`      | `Record<string, unknown>`                                  | undefined             | Application metadata for the SDK Start route.                                                                                                                               |
| `container`     | `HTMLElement`                                              | document.body         | Element for avatar media.                                                                                                                                                   |
| `signal`        | `AbortSignal`                                              | undefined             | Cancels connection and cleans up an already-issued grant.                                                                                                                   |
| `inputMode`     | `InputMode`                                                | Grant/persona setting | Initial mode. Forward it to your own endpoint when using createSession.                                                                                                     |
| `devices`       | `{ mic?: string; camera?: string; speaker?: string }`      | Browser defaults      | Selected microphone, camera and speaker IDs.                                                                                                                                |
| `camera`        | `'off' \| 'optional' \| 'required'`                        | `'off'`               | Camera to request before `createSession`/`persona` creates the session. `required` asks with the microphone. Whether it is used follows the grant's `client_config.camera`. |
| `onSession`     | `(session: PersonaSession) => void`                        | undefined             | Observe the session before provider startup and subscribe to early events.                                                                                                  |

### `PersonaClient` methods and properties

| Name                 | Type                                                                        | Default | Purpose                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `devices`            | `DeviceManager`                                                             | —       | Local DeviceManager, available before connection.                                                                                                                            |
| `prepareMicrophone`  | `(options?: PrepareMicrophoneOptions) => Promise<void>`                     | —       | Prepare a working microphone before fetching a grant.                                                                                                                        |
| `releaseMicrophone`  | `() => void`                                                                | —       | Cancel pre-flight and close the prepared microphone.                                                                                                                         |
| `prepareCamera`      | `(options?: PrepareCameraOptions) => Promise<void>`                         | —       | Prepare a working camera before fetching a grant (`deviceId`, `signal`). Makes no server calls.                                                                              |
| `releaseCamera`      | `() => void`                                                                | —       | Cancel camera pre-flight and close the prepared camera.                                                                                                                      |
| `connect`            | `(options: ConnectOptions) → Promise<PersonaSession>`                       | —       | Connect and return the session. Calls without a grant or with the same grant share the in-flight promise. A different grant rejects with `connect_in_progress` and is ended. |
| `listDevices`        | `() → Promise<MediaDeviceInfo[]>`                                           | —       | List local browser media devices.                                                                                                                                            |
| `requestPermissions` | `(options: { audio: boolean; video: boolean }) → Promise<MediaPermissions>` | —       | Ask for the specified browser media permissions.                                                                                                                             |
| `onDeviceChange`     | `(callback: () => void) → () => void`                                       | —       | Subscribe to device changes and return an unsubscribe function.                                                                                                              |
| `getPreviewStream`   | `() → MediaStream \| undefined`                                             | —       | Get the local camera preview stream, when open.                                                                                                                              |

### `PersonaSession` methods and properties

| Name                    | Type                                                                                       | Default | Purpose                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `on`                    | `(event: K, callback: (value: SessionEvents[K]) => void) → () => void`                     | —       | Subscribe to a typed event. Returns an unsubscribe function.                                                                                                    |
| `connect`               | `() → Promise<void>`                                                                       | —       | Begin provider startup. PersonaClient calls this for you.                                                                                                       |
| `switchProvider`        | `(target?: ProviderName) → Promise<void>`                                                  | —       | Switch to a provider or let the SDK select the next eligible target.                                                                                            |
| `setInputMode`          | `(mode: 'hands_free' \| 'push_to_talk') → Promise<void>`                                   | —       | Apply hands-free or push-to-talk mode.                                                                                                                          |
| `pushToTalk`            | `(pressed: boolean) → boolean`                                                             | —       | Start or release a hold. Returns whether the transition was accepted. With `brain_mode: "provider"` it only unmutes and mutes the microphone.                   |
| `cancelTalk`            | `() → boolean`                                                                             | —       | Discard the current hold, if any.                                                                                                                               |
| `canTalk`               | `boolean`                                                                                  | —       | Whether this session can take a push-to-talk hold.                                                                                                              |
| `setMicEnabled`         | `(enabled: boolean) → Promise<void>`                                                       | —       | Toggle the microphone.                                                                                                                                          |
| `setCameraEnabled`      | `(enabled: boolean) → Promise<{ supported: boolean }>`                                     | —       | Toggle the camera and report whether forwarding is supported. When the attempt's camera is `off`, it never opens the camera and returns `{ supported: false }`. |
| `isCameraEnabled`       | `() → boolean`                                                                             | —       | Whether the local camera is on in this session.                                                                                                                 |
| `getCameraPolicy`       | `() → 'off' \| 'optional' \| 'required'`                                                   | —       | Camera policy of the current attempt. May change on failover.                                                                                                   |
| `getBrainMode`          | `() → 'sdk' \| 'provider'`                                                                 | —       | Brain of the current attempt. May change on failover.                                                                                                           |
| `setMicDevice`          | `(id: string) → Promise<void>`                                                             | —       | Select the microphone ID.                                                                                                                                       |
| `setCameraDevice`       | `(id: string) → Promise<void>`                                                             | —       | Select the camera ID.                                                                                                                                           |
| `setSpeakerDevice`      | `(id: string) → Promise<void>`                                                             | —       | Select the speaker ID.                                                                                                                                          |
| `interrupt`             | `() → void`                                                                                | —       | Interrupt current avatar speech.                                                                                                                                |
| `resumeAudio`           | `() → Promise<void>`                                                                       | —       | Resume playback after browser autoplay blocking.                                                                                                                |
| `end`                   | `() → Promise<EndResult>`                                                                  | —       | Release local media and request server cleanup. Returns stop: confirmed, pending or unknown.                                                                    |
| `say`                   | `(text: string) → Promise<boolean>`                                                        | —       | Have the avatar say exact words when nobody else is speaking. False if the call ended first or the provider refused.                                            |
| `getStopState`          | `() → StopState`                                                                           | —       | Last known server cleanup status.                                                                                                                               |
| `id`                    | `string`                                                                                   | —       | Stable SDK session ID.                                                                                                                                          |
| `getRemainingProviders` | `() → ProviderName[]`                                                                      | —       | Remaining automatic failover candidates.                                                                                                                        |
| `getInputMode`          | `() → 'hands_free' \| 'push_to_talk'`                                                      | —       | Current interaction mode.                                                                                                                                       |
| `getState`              | `() → SessionState`                                                                        | —       | Current session state.                                                                                                                                          |
| `getTranscript`         | `() → TranscriptEvent[]`                                                                   | —       | All received turns, including partials.                                                                                                                         |
| `getActiveProvider`     | `() → ProviderName`                                                                        | —       | Currently active provider.                                                                                                                                      |
| `getMediaStreams`       | `() → { microphone?: MediaStream; avatarVideo?: MediaStream; avatarAudio?: MediaStream; }` | —       | Current microphone, avatar video and avatar audio streams.                                                                                                      |

### Session events

The browser can wait and rejoin the current provider after a network drop. If the avatar still plays during a server outage, the call stays live. While waiting for media, the state is `failing_over`. See [Failover and recovery](https://ixylor-persona.vercel.app/docs/failover#when-the-connection-drops).

| Name          | Type                                                                        | Default | Purpose                                                                                   |
| ------------- | --------------------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `state`       | `SessionState`                                                              | —       | Session state transition.                                                                 |
| `transcript`  | `TranscriptEvent`                                                           | —       | New or updated transcript segment.                                                        |
| `failover`    | `{ from: string; to: string; reason: string; manual: boolean }`             | —       | Provider switch and reason.                                                               |
| `provider`    | `ProviderName`                                                              | —       | Active provider has changed.                                                              |
| `speaking`    | `{ role: 'user' \| 'assistant'; speaking: boolean }`                        | —       | Speech started or stopped for a role.                                                     |
| `error`       | `PersonaError`                                                              | —       | A typed session error.                                                                    |
| `turn`        | `TurnEvent`                                                                 | —       | Push-to-talk turn state or timing update.                                                 |
| `talk`        | `{ available: boolean }`                                                    | —       | Whether a new talk hold is available.                                                     |
| `metrics`     | `{ turn_id: string; release_to_first_audio_ms: number; source?: string }`   | —       | Estimated push-to-talk latency and its speech-onset signal.                               |
| `idle`        | `{ state: 'idle' \| 'active' \| 'ended'; ends_in_seconds: number \| null }` | —       | See [Idle detection](https://ixylor-persona.vercel.app/docs/cost-safety#end-quiet-calls). |
| `network`     | `{ state, side }`                                                           | —       | State is `weak`, `lost`, `rejoining` or `back`. Side is `user`, `provider` or `server`.   |
| `ending_soon` | `{ ends_in_seconds: number }`                                               | —       | Sent once when the call reaches the persona's time warning.                               |
| `end`         | `EndResult`                                                                 | —       | Result of the session cleanup request.                                                    |

### `new PersonaError(...)`

| Name       | Type      | Default   | Purpose                                         |
| ---------- | --------- | --------- | ----------------------------------------------- |
| `code`     | `string`  | Required  | Stable machine-readable error code.             |
| `message`  | `string`  | Required  | Human-readable explanation.                     |
| `provider` | `string`  | undefined | Associated provider, if known.                  |
| `cause`    | `unknown` | undefined | Underlying error, if available.                 |
| `status`   | `number`  | undefined | HTTP status for server responses, if available. |

<!-- END GENERATED TS API -->

### PersonaError codes

The SDK also preserves stable error codes returned by your server, including FastAPI's `detail.error` response. The server or a custom adapter may supply additional codes. [Server error codes](https://github.com/ixylor/persona/tree/main/packages/python#session-startup-error-codes)

| Code                                                                                                                                                                                                                       | Meaning                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `aborted`, `ended`                                                                                                                                                                                                         | Caller canceled or the session ended during work.                                                      |
| `mic_permission_denied`, `mic_not_found`, `mic_in_use`, `microphone_not_ready`, `microphone_lost`, `camera_permission_denied`, `camera_not_found`, `camera_in_use`, `camera_not_ready`, `media_error`, `media_unsupported` | Microphone or camera access failed, a required device was not prepared, or media APIs are unavailable. |
| `connect_in_progress`                                                                                                                                                                                                      | A different grant was supplied while another connect was in flight. Its session was ended.             |
| `invalid_grant`, `invalid_response`, `server_error`, `network_error`, `unauthorized`                                                                                                                                       | Invalid credentials or response, non-successful server response, or fetch failure.                     |
| `connect_error`, `provider_unavailable`, `provider_error`, `provider_warning`                                                                                                                                              | Connection/adapter failure or warning from the provider.                                               |
| `start_timeout`, `control_timeout`, `heartbeat_timeout`, `server_timeout`, `stop_timeout`, `end_timeout`                                                                                                                   | Deadline for the named operation. Some are reported in logs or trigger failover.                       |
| `no_provider_left`                                                                                                                                                                                                         | No eligible provider remains.                                                                          |
| `autoplay_blocked`                                                                                                                                                                                                         | Browser playback could not resume.                                                                     |
| `turn_too_long`, `turn_mode_failed`, `turn_mode_mismatch`, `turn_commit_failed`, `turn_send_failed`                                                                                                                        | Provider text limit or a turn-control failure.                                                         |
| `say_empty`, `say_too_long`, `say_unsupported`, `say_timeout`, `say_failed`                                                                                                                                                | The words given to `say` are empty or too long, or the provider did not speak them. The call goes on.  |
| `anam_channel_closed`, `daily_call_conflict`, `daily_error`, `left_meeting`, `replica_left`                                                                                                                                | Provider data channel or room failure.                                                                 |

## Going to production

- Use HTTPS for media permissions and keep the FastAPI backend on one worker, or run several servers with its Redis store.
- Obtain grants through an authenticated endpoint. Keep capabilities in memory and use `createSession` on Start.
- Call `session.end()` on explicit exit or UI teardown and display its stop state if you need confirmation. Cap session duration and concurrency on the server.

[Browser client](https://ixylor-persona.vercel.app/docs/browser-client) · [Deployment](https://ixylor-persona.vercel.app/docs/deployment) · [Cost safety](https://ixylor-persona.vercel.app/docs/cost-safety)
