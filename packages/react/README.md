# @ixylor/persona-react

`@ixylor/persona-react` provides a ready-made avatar room and session, transcript, device and push-to-talk hooks for React apps.

```sh
npm install @ixylor/persona @ixylor/persona-react
```

The room uses [`@ixylor/persona`](https://www.npmjs.com/package/@ixylor/persona) for browser media and talks to a FastAPI backend using [`ixylor-persona`](https://pypi.org/project/ixylor-persona/).

## Backend setup

Use the FastAPI SDK to create grants. Deployment setup uses environment variables and the CLI once for the SDK brain, or provider keys and hosted resource IDs for the provider's own LLM. Your FastAPI endpoint builds each persona at runtime from app data. Both modes return the same grant.

[Python setup guide](https://github.com/ixylor/persona/tree/main/packages/python#how-configuration-works) · [Quick start](https://ixylor-persona.vercel.app/docs/quick-start#how-configuration-works)

## Add the room

Pass your application's access token as a prop after sign-in. On Start the room shows `Allow microphone`, prepares the selected microphone, calls the endpoint for a grant, then connects. Permission errors leave the room without a session. The root `PersonaProvider` points at the SDK router. Your `createSession` callback calls your application's Start endpoint.

Set `camera` to match the persona's camera policy on the server. With `"off"` (the default) the room shows no camera controls and never asks for the camera. With `"optional"` the user can preview and turn on the camera before joining or during the call. With `"required"` Start shows `Allow microphone and camera` and asks for both before your endpoint is called. If the user refuses either one, no session is created and the room explains which permission is missing.

When the persona uses a provider-hosted LLM (the grant's `brain_mode` is `"provider"`), Hold to talk only unmutes the microphone while held and mutes it on release. The provider's LLM hears the speech directly, so the avatar may reply during a pause while the button is still held. With the SDK brain, the avatar waits for the release.

```tsx
'use client';

import { PersonaProvider, PersonaRoom } from '@ixylor/persona-react';
import '@ixylor/persona-react/styles.css';

export function AvatarRoom({ appToken }: { appToken: string }) {
  return (
    <PersonaProvider baseUrl="/persona">
      <PersonaRoom
        createSession={({ inputMode }) =>
          fetch('/api/avatar/start', {
            method: 'POST',
            headers: { Authorization: `Bearer ${appToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ input_mode: inputMode }),
          })
        }
      />
    </PersonaProvider>
  );
}
```

## Build a custom room with hooks

Use this component below a `PersonaProvider` in place of `PersonaRoom`. `connect({ createSession })` prepares the microphone before calling your endpoint. Pass `camera: 'required'` to prepare the camera as well. For a directly fetched grant, call `await prepareMicrophone({ deviceId })`, plus `await prepareCamera({ deviceId })` when the persona needs the camera, then fetch the grant and call `connect({ grant })`. A grant whose camera is `required` rejects with `camera_not_ready` if no camera was prepared, and the client ends that session. Call `releaseMicrophone()` and `releaseCamera()` if the user cancels before connecting. `brainMode` reports whether push to talk commits whole turns (`"sdk"`) or only mutes and unmutes the microphone (`"provider"`).

```tsx
import { useRef } from 'react';
import { usePersonaSession, useTranscript } from '@ixylor/persona-react';

export function AvatarControls({ appToken }: { appToken: string }) {
  const container = useRef<HTMLDivElement>(null);
  const { connect, end, state, error } = usePersonaSession();
  const transcript = useTranscript();

  return (
    <section aria-label="Avatar">
      <div ref={container} />
      <button
        disabled={!['idle', 'ended', 'error'].includes(state)}
        onClick={() => {
          void connect({
            container: container.current ?? undefined,
            createSession: ({ inputMode }) =>
              fetch('/api/avatar/start', {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${appToken}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ input_mode: inputMode }),
              }),
          }).catch(() => undefined); // The hook exposes the error below.
        }}
      >
        Start
      </button>
      <button onClick={() => void end()}>End</button>
      <p role="status">{error?.message ?? state}</p>
      <ol aria-live="polite">
        {transcript.map((turn) => (
          <li key={turn.id}>{turn.text}</li>
        ))}
      </ol>
    </section>
  );
}
```

## API reference

Mount these hooks inside `PersonaProvider`. `Provider` is `"anam" | "tavus"`; `Failover` and `Speaking` are the browser SDK's corresponding event payloads. `Listener<T>` takes one `T` value and returns void.

<!-- BEGIN GENERATED TS API -->

### `PersonaProvider` props

| Name            | Type                            | Default      | Purpose                                  |
| --------------- | ------------------------------- | ------------ | ---------------------------------------- |
| `children`      | `ReactNode`                     | Required     | Room or custom hooks under the provider. |
| `baseUrl`       | `string`                        | `'/persona'` | URL prefix of the FastAPI SDK router.    |
| `clientOptions` | `Partial<PersonaClientOptions>` | undefined    | Override browser SDK options.            |
| `client`        | `PersonaClient`                 | undefined    | Use an existing PersonaClient.           |
| `debug`         | `boolean`                       | undefined    | Enable default client debug logging.     |

### `PersonaRoom` props

| Name                 | Type                                | Default   | Purpose                                                                                                                                                           |
| -------------------- | ----------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `persona`            | `string`                            | undefined | Optional registered persona name for the SDK route.                                                                                                               |
| `createSession`      | `ConnectOptions['createSession']`   | undefined | Request an application grant after Start and microphone approval.                                                                                                 |
| `metadata`           | `Record<string, unknown>`           | undefined | Application metadata for the SDK route.                                                                                                                           |
| `onEnd`              | `() => void`                        | undefined | Called after the room's End action resolves.                                                                                                                      |
| `onError`            | `(error: PersonaError) => void`     | undefined | Receives a typed error.                                                                                                                                           |
| `onTranscript`       | `(event: TranscriptEvent) => void`  | undefined | Receives new or updated transcript segments.                                                                                                                      |
| `onFailover`         | `(event: Failover) => void`         | undefined | Receives provider switch events.                                                                                                                                  |
| `onStateChange`      | `(state: SessionState) => void`     | undefined | Receives session state changes.                                                                                                                                   |
| `onSpeaking`         | `(event: Speaking) => void`         | undefined | Receives speech activity by role.                                                                                                                                 |
| `onIdle`             | `(event: IdleEvent) => void`        | undefined | Receives idle detection events.                                                                                                                                   |
| `onNetwork`          | `(event: NetworkEvent) => void`     | undefined | Receives weak, lost, rejoining and back events.                                                                                                                   |
| `onEndingSoon`       | `(event: EndingSoonEvent) => void`  | undefined | Receives the call's time warning when enabled.                                                                                                                    |
| `onInterrupt`        | `() => void`                        | undefined | Called when the user presses Interrupt.                                                                                                                           |
| `className`          | `string`                            | `''`      | Additional CSS classes.                                                                                                                                           |
| `labels`             | `Record<string, string>`            | `{}`      | Overrides named room labels for localization.                                                                                                                     |
| `showTranscript`     | `boolean`                           | `true`    | Shows the transcript pane.                                                                                                                                        |
| `showProviderSwitch` | `boolean`                           | `true`    | Shows manual provider switching while another provider is available.                                                                                              |
| `showInterrupt`      | `boolean`                           | `true`    | Shows the interrupt control.                                                                                                                                      |
| `initialInputMode`   | `InputMode`                         | undefined | Starts in the given mode, or follows the session configuration when omitted.                                                                                      |
| `camera`             | `'off' \| 'optional' \| 'required'` | `'off'`   | Camera use. `off` hides camera controls. `optional` lets the user turn it on. `required` asks for it with the microphone on Start, before any session is created. |

The room shows short notices for weak, lost and rejoining connections, and for an upcoming time limit. Override them with `labels.networkWeak`, `labels.networkLost`, `labels.networkRejoining` and `labels.endingSoon`. The hook also exposes the `onNetwork` and `onEndingSoon` subscriptions.

### `usePersonaSession()`

| Name                | Type                                                                                                                                                  | Initial value | Purpose                                                                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session`           | `PersonaSession \| null`                                                                                                                              | null          | Connected or connecting PersonaSession.                                                                                                          |
| `sessionId`         | `string \| null`                                                                                                                                      | null          | SDK ID when a session exists.                                                                                                                    |
| `state`             | `SessionState`                                                                                                                                        | idle          | Current connection state.                                                                                                                        |
| `provider`          | `"anam" \| "tavus" \| null`                                                                                                                           | null          | Active provider.                                                                                                                                 |
| `error`             | `PersonaError \| null`                                                                                                                                | null          | Latest typed error.                                                                                                                              |
| `speaking`          | `boolean`                                                                                                                                             | false         | Whether the avatar is speaking.                                                                                                                  |
| `failover`          | `{ from: string; to: string; reason: string; manual: boolean; } \| null`                                                                              | null          | Latest provider switch event.                                                                                                                    |
| `startedAt`         | `number \| null`                                                                                                                                      | null          | Session start timestamp in milliseconds.                                                                                                         |
| `endedAt`           | `number \| null`                                                                                                                                      | null          | Session end timestamp in milliseconds.                                                                                                           |
| `usedProviders`     | `("anam" \| "tavus")[]`                                                                                                                               | []            | Providers used in the current session.                                                                                                           |
| `brainMode`         | `'sdk' \| 'provider' \| null`                                                                                                                         | null          | Brain of the current attempt. With `provider`, push to talk only mutes and unmutes the microphone. May change on failover.                       |
| `prepareMicrophone` | `(options?: PrepareMicrophoneOptions) => Promise<void>`                                                                                               | —             | Prepare the microphone before fetching a grant.                                                                                                  |
| `releaseMicrophone` | `() => void`                                                                                                                                          | —             | Release the prepared microphone on cancellation.                                                                                                 |
| `prepareCamera`     | `(options?: PrepareCameraOptions) => Promise<void>`                                                                                                   | —             | Prepare the camera before fetching a grant. Rejects with `camera_permission_denied`, `camera_not_found`, `camera_in_use` or `media_unsupported`. |
| `releaseCamera`     | `() => void`                                                                                                                                          | —             | Release the prepared camera on cancellation.                                                                                                     |
| `connect`           | `(persona?: string \| SessionConnectOptions, metadata?: Record<string, unknown>, container?: HTMLElement, options?: ConnectOptions) => Promise<void>` | —             | Connect with an options object or registered persona name. The remaining positional arguments support the registered-persona form.               |
| `end`               | `() => Promise<void>`                                                                                                                                 | —             | End the current session.                                                                                                                         |
| `switchProvider`    | `(target?: Provider) => Promise<void>`                                                                                                                | —             | Request a manual provider switch.                                                                                                                |
| `say`               | `(text: string) => Promise<boolean>`                                                                                                                  | —             | Have the avatar say exact words, without the LLM.                                                                                                |
| `onStateChange`     | `(listener: Listener<SessionState>) => () => void`                                                                                                    | —             | Subscribe to state changes and return an unsubscribe function.                                                                                   |
| `onTranscript`      | `(listener: Listener<TranscriptEvent>) => () => void`                                                                                                 | —             | Subscribe to transcript segments and return an unsubscribe function.                                                                             |
| `onFailover`        | `(listener: Listener<Failover>) => () => void`                                                                                                        | —             | Subscribe to provider switches and return an unsubscribe function.                                                                               |
| `onSpeaking`        | `(listener: Listener<Speaking>) => () => void`                                                                                                        | —             | Subscribe to speaking state and return an unsubscribe function.                                                                                  |
| `onIdle`            | `(listener: Listener<IdleEvent>) => () => void`                                                                                                       | —             | Subscribe to idle detection and return an unsubscribe function.                                                                                  |
| `onError`           | `(listener: Listener<PersonaError>) => () => void`                                                                                                    | —             | Subscribe to typed errors and return an unsubscribe function.                                                                                    |

### Hook connect options

| Name            | Type                                                       | Default   | Purpose                                                                           |
| --------------- | ---------------------------------------------------------- | --------- | --------------------------------------------------------------------------------- |
| `grant`         | `unknown`                                                  | undefined | Grant obtained after microphone (and camera) pre-flight.                          |
| `createSession` | `(options: { inputMode?: InputMode }) => Promise<unknown>` | undefined | Callback to obtain the grant from your endpoint.                                  |
| `inputMode`     | `InputMode`                                                | undefined | Initial interaction mode.                                                         |
| `devices`       | `{ mic?: string; camera?: string; speaker?: string }`      | undefined | Selected mic, camera and speaker IDs.                                             |
| `camera`        | `'off' \| 'optional' \| 'required'`                        | `'off'`   | `required` asks for the camera with the microphone before the session is created. |
| `persona`       | `string`                                                   | undefined | Registered persona name.                                                          |
| `metadata`      | `Record<string, unknown>`                                  | undefined | Application metadata for the SDK route.                                           |
| `container`     | `HTMLElement`                                              | undefined | Host element for provider media.                                                  |

### `useTranscript()`

Returns `TranscriptEvent[]`, initially empty, with ordered partial and final captions.

### `useMediaPermissions()`

| Name          | Type                                                                          | Initial value      | Purpose                                                                  |
| ------------- | ----------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------ |
| `permissions` | `MediaPermissions`                                                            | audio/video prompt | Current audio and video permission status.                               |
| `request`     | `(options: { audio: boolean; video: boolean; }) => Promise<MediaPermissions>` | —                  | Ask the browser for audio and/or video permission and return the result. |

### `useDevices()`

| Name                 | Type                                                                          | Initial value      | Purpose                                                 |
| -------------------- | ----------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------- |
| `microphones`        | `MediaDeviceInfo[]`                                                           | []                 | Available audio input devices.                          |
| `cameras`            | `MediaDeviceInfo[]`                                                           | []                 | Available video input devices.                          |
| `speakers`           | `MediaDeviceInfo[]`                                                           | []                 | Available audio output devices.                         |
| `selected`           | `{ mic: string; camera: string; speaker: string; }`                           | Empty IDs          | IDs for the chosen mic, camera and speaker.             |
| `permission`         | `MediaPermissions`                                                            | audio/video prompt | Permission status from the last request.                |
| `requestPermissions` | `(options: { audio: boolean; video: boolean; }) => Promise<MediaPermissions>` | —                  | Request audio and/or video and refresh the device list. |
| `setMic`             | `(id: string) => Promise<void>`                                               | —                  | Choose the mic ID and update a live session.            |
| `setCamera`          | `(id: string) => Promise<void>`                                               | —                  | Choose the camera ID and update a live session.         |
| `setSpeaker`         | `(id: string) => Promise<void>`                                               | —                  | Choose the speaker ID and update a live session.        |

### `usePushToTalk(options = {})` options

| Name      | Type      | Default   | Purpose                                     |
| --------- | --------- | --------- | ------------------------------------------- |
| `key`     | `string`  | `'Space'` | KeyboardEvent.code for a push-to-talk hold. |
| `enabled` | `boolean` | true      | Enable the keyboard hold behavior.          |

### `usePushToTalk()`

| Name          | Type                                                                                                                                                                                                                                                                                                                                                                                                                     | Initial value         | Purpose                                                |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- | ------------------------------------------------------ |
| `pressed`     | `boolean`                                                                                                                                                                                                                                                                                                                                                                                                                | false                 | Whether the talk button is held.                       |
| `turn`        | `TurnEvent \| null`                                                                                                                                                                                                                                                                                                                                                                                                      | null                  | Most recent turn event.                                |
| `missed`      | `boolean`                                                                                                                                                                                                                                                                                                                                                                                                                | false                 | Brief indication that the hold captured no speech.     |
| `available`   | `boolean`                                                                                                                                                                                                                                                                                                                                                                                                                | true before a session | Whether a hold can start.                              |
| `press`       | `() => void`                                                                                                                                                                                                                                                                                                                                                                                                             | —                     | Begin a manual hold.                                   |
| `release`     | `() => void`                                                                                                                                                                                                                                                                                                                                                                                                             | —                     | Release a manual hold.                                 |
| `cancel`      | `() => void`                                                                                                                                                                                                                                                                                                                                                                                                             | —                     | Discard the active hold.                               |
| `buttonProps` | `{ 'aria-pressed': boolean; 'data-psdk-talk': string; onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void; onBlur: () => void; onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void; onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void; onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void; onKeyUp: (event: ReactKeyboardEvent<HTMLButtonElement>) => void; }` | —                     | Spread these ARIA and input event props onto a button. |

<!-- END GENERATED TS API -->

## Going to production

- Serve over HTTPS and forward the authenticated Start request and SDK routes to the FastAPI backend. Run one worker, or several servers with the Redis store.
- Enforce limits on the server and keep the room's `createSession` callback tied to Start and microphone permission.
- Keep End accessible in custom controls and display failures or pending cleanup. Use the SDK watchdog and provider caps for abandoned sessions.

[React guide](https://ixylor-persona.vercel.app/docs/react) · [Custom endpoints](https://ixylor-persona.vercel.app/docs/runtime-personas) · [Cost safety](https://ixylor-persona.vercel.app/docs/cost-safety)

The room offers Cancel during setup and a Devices menu during the call. Camera status distinguishes the local preview from sharing with the avatar. Set `--psdk-accent-fg` to customize text on primary buttons. Setting only `--psdk-accent` keeps that text white.
