/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { StrictMode, useEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ConformanceStream,
  ConformanceTrack,
} from '../../client/test/conformance/adapter.conformance';
import { answer } from './turn-answer';
import {
  FakeAdapter,
  PersonaClient,
  type SessionGrant,
  type TranscriptEvent,
} from '@ixylor/persona';
import {
  PersonaProvider,
  PersonaRoom,
  useDevices,
  useMediaPermissions,
  usePersonaSession,
  useTranscript,
} from '../src';

const anam: SessionGrant = {
  session_id: 'ps_react',
  persona: 'demo',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  credentials: { type: 'anam', session_token: 'fake' },
  client_config: {
    start_timeout_ms: 5000,
    media_stall_ms: 10000,
    input_mode: 'hands_free',
    camera_to_provider: false,
  },
};
const tavus: SessionGrant = {
  ...anam,
  provider: 'tavus',
  attempt: 2,
  remaining: [],
  credentials: {
    type: 'tavus',
    conversation_id: 'fake',
    room_url: 'https://daily.invalid',
    meeting_token: 'fake',
  },
};
let first: FakeAdapter;
let second: FakeAdapter;
let fetcher: ReturnType<typeof vi.fn>;
let client: PersonaClient;
beforeEach(() => {
  first = new FakeAdapter();
  second = new FakeAdapter();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async ({ audio, video }: MediaStreamConstraints) => {
        const selected =
          typeof audio === 'object' && !Array.isArray(audio) ? audio.deviceId : undefined;
        const deviceId =
          selected && typeof selected === 'object' && !Array.isArray(selected)
            ? selected.exact
            : undefined;
        const track = audio
          ? new ConformanceTrack('audio', typeof deviceId === 'string' ? deviceId : undefined)
          : undefined;
        const tracks = [track, video ? new ConformanceTrack('video') : undefined].filter(
          (item): item is ConformanceTrack => item !== undefined,
        );
        return new ConformanceStream(tracks) as unknown as MediaStream;
      }),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  fetcher = vi.fn(async (url: string, init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith('/failover') ? tavus : url.endsWith('/sessions') ? anam : answer(url, init),
  }));
  client = new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => first, tavus: () => second },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
/** Serve an Anam grant whose persona lets the user turn the camera on. */
function serveCameraGrant(sent = false): void {
  const optional = {
    ...anam,
    client_config: { ...anam.client_config, camera: 'optional', camera_to_provider: sent },
  };
  fetcher.mockImplementation(async (url: string, init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith('/failover') ? tavus : url.endsWith('/sessions') ? optional : answer(url, init),
  }));
}
function mount(props: Partial<React.ComponentProps<typeof PersonaRoom>> = {}) {
  return render(
    <PersonaProvider client={client}>
      <PersonaRoom persona="demo" {...props} />
    </PersonaProvider>,
  );
}

it('renders idle device controls and moves from Start to live', async () => {
  mount();
  expect(screen.getByRole('button', { name: 'Start' })).toBeVisible();
  expect(screen.getByRole('combobox', { name: 'Microphone' })).toBeVisible();
  expect(screen.getByRole('meter', { name: 'Microphone level' })).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'End' })).toBeVisible());
  expect(screen.getByText('Anam')).toBeVisible();
  expect(screen.getByRole('log', { name: 'Transcript' })).toHaveAttribute('aria-live', 'polite');
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
  expect(screen.getByText('Session ended')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Start again' })).toBeVisible();
});

function customerGrant(): SessionGrant {
  return {
    ...anam,
    session_id: 'ps_' + 'a'.repeat(26),
    client_token: 'a'.repeat(43),
    max_session_seconds: 900,
    deadline_at: new Date(Date.now() + 900_000).toISOString(),
    client_config: { ...anam.client_config, ptt: {} },
  };
}

it('calls the customer endpoint on Start and connects with its grant', async () => {
  const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
  const stream = await getUserMedia({ audio: true });
  getUserMedia.mockClear();
  let allow = (): void => undefined;
  getUserMedia.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        allow = () => resolve(stream);
      }),
  );
  const createSession = vi.fn(async () => new Response(JSON.stringify(customerGrant())));
  const start = vi.spyOn(first, 'start');
  mount({ persona: undefined, createSession, initialInputMode: 'push_to_talk' });
  expect(createSession).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  const permission = screen.getByRole('status');
  const permissionText = permission.textContent;
  expect(createSession).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  await act(async () => allow());
  const end = await screen.findByRole('button', { name: 'End' });

  await userEvent.click(end);
  expect(permissionText).toMatch(/^Allow microphone/);
  expect(createSession).toHaveBeenCalledTimes(1);
  expect(createSession).toHaveBeenCalledWith(
    { inputMode: 'push_to_talk' },
    expect.any(AbortSignal),
  );
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  expect(getUserMedia).toHaveBeenCalledBefore(createSession);
  expect(createSession).toHaveBeenCalledBefore(start);
  expect(first.contexts[0]).toMatchObject({ micMuted: true });
  expect(fetcher).not.toHaveBeenCalledWith('/persona/sessions', expect.anything());
});

it('exposes microphone pre-flight for a custom grant flow', async () => {
  const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
  const createSession = vi.fn(async () => customerGrant());
  const start = vi.spyOn(first, 'start');
  function Controls() {
    const { prepareMicrophone, releaseMicrophone, connect, end, state } = usePersonaSession();
    const begin = async () => {
      await prepareMicrophone();
      const grant = await createSession();
      await connect({ grant });
    };
    return (
      <>
        <button onClick={() => void begin()}>Start custom</button>
        <button onClick={() => void end()}>End custom</button>
        <button onClick={releaseMicrophone}>Cancel custom</button>
        <output>{state}</output>
      </>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Controls />
    </PersonaProvider>,
  );

  await userEvent.click(screen.getByRole('button', { name: 'Start custom' }));
  expect(await screen.findByText('live')).toBeVisible();
  expect(getUserMedia).toHaveBeenCalledBefore(createSession);
  expect(createSession).toHaveBeenCalledBefore(start);
  await userEvent.click(screen.getByRole('button', { name: 'End custom' }));
  await userEvent.click(screen.getByRole('button', { name: 'Cancel custom' }));
});

it('cancels a pending microphone prompt from custom controls without creating a session', async () => {
  const track = new ConformanceTrack();
  let allow = (): void => undefined;
  vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        allow = () => resolve(new ConformanceStream([track]) as unknown as MediaStream);
      }),
  );
  const createSession = vi.fn(async () => customerGrant());
  function Controls() {
    const { connect, end, state } = usePersonaSession();
    return (
      <>
        <button onClick={() => void connect({ createSession })}>Start custom</button>
        <button onClick={() => void end()}>Cancel custom</button>
        <output>{state}</output>
      </>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Controls />
    </PersonaProvider>,
  );

  await userEvent.click(screen.getByRole('button', { name: 'Start custom' }));
  expect(screen.getByText('requesting_permissions')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel custom' }));
  await act(async () => allow());

  expect(screen.getByText('ended')).toBeVisible();
  expect(createSession).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(track.stopped).toBe(true);
});

it('applies a microphone selected while live through the devices hook', async () => {
  const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
  function Controls() {
    const { connect, end, state } = usePersonaSession();
    const devices = useDevices();
    return (
      <>
        <button onClick={() => void connect('demo')}>Start custom</button>
        <button onClick={() => void devices.setMic('mic-2')}>Select microphone</button>
        <button onClick={() => void end()}>End custom</button>
        <output>{state}</output>
      </>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Controls />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Start custom' }));
  expect(await screen.findByText('live')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Select microphone' }));

  expect(getUserMedia).toHaveBeenCalledWith({
    audio: { deviceId: { exact: 'mic-2' } },
    video: false,
  });
  expect(first.calls).toContain('mic:mic-2');
  await userEvent.click(screen.getByRole('button', { name: 'End custom' }));
});

it('clears the previous session id and reports a typed customer API error on reconnect', async () => {
  const grant = customerGrant();
  const createSession = vi
    .fn()
    .mockResolvedValueOnce(grant)
    .mockResolvedValueOnce({ detail: { error: 'tavus_face_not_found' } });
  function Controls() {
    const room = usePersonaSession();
    const { connect } = room;
    const inputMode = 'push_to_talk';
    const devices = { mic: '' };
    const container = document.body;
    const start = () => connect({ createSession, inputMode, devices, container });
    return (
      <>
        <button onClick={() => void start()}>Connect</button>
        <output>{room.sessionId ?? 'No session'}</output>
        <output>{room.error?.code}</output>
        <button onClick={() => void room.end()}>Disconnect</button>
      </>
    );
  }

  render(
    <PersonaProvider client={client}>
      <Controls />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
  expect(await screen.findByText(grant.session_id)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
  await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
  expect(await screen.findByText('tavus_face_not_found')).toBeVisible();
  expect(screen.getByText('No session')).toBeVisible();
});

it('keeps focus in the room as Start and End are replaced', async () => {
  mount();
  screen.getByRole('button', { name: 'Start' }).focus();
  await userEvent.keyboard('{Enter}');

  const end = await screen.findByRole('button', { name: 'End' });
  expect(end).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(await screen.findByRole('button', { name: 'Start again' })).toHaveFocus();
});

it('exposes the avatar video container as a named region', () => {
  mount();
  expect(screen.getByRole('region', { name: 'Avatar video' })).toBeVisible();
});

it('keeps partial captions visible and exposes the finalized turn to the live region', async () => {
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  const turn: TranscriptEvent = {
    id: 'turn1',
    role: 'assistant',
    text: 'First words',
    final: false,
    interrupted: false,
    provider: 'anam',
  };
  const log = screen.getByRole('log', { name: 'Transcript' });

  act(() => first.emit('transcript', turn));
  const partial = screen.getByText('First words');
  expect(partial).toBeVisible();
  expect(partial).toHaveAttribute('aria-hidden', 'true');
  act(() => first.emit('transcript', { ...turn, text: 'Final words', final: true }));

  const final = screen.getByText('Final words');
  expect(log).toContainElement(final);
  expect(final).not.toHaveAttribute('aria-hidden', 'true');
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('shows actionable guidance when browser media is unsupported', async () => {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(/HTTPS or localhost/);
  expect(alert).toHaveAttribute('data-code', 'media_unsupported');
  expect(fetcher).not.toHaveBeenCalled();
});

it('refreshes devices when devicechange fires after StrictMode replays effects', async () => {
  const devices = Object.assign(new EventTarget(), {
    enumerateDevices: vi.fn<() => Promise<MediaDeviceInfo[]>>().mockResolvedValue([]),
  });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices });
  render(
    <StrictMode>
      <PersonaProvider client={client}>
        <PersonaRoom persona="demo" />
      </PersonaProvider>
    </StrictMode>,
  );
  await act(async () => {});
  devices.enumerateDevices.mockResolvedValue([
    {
      deviceId: 'plugged-in',
      label: 'New microphone',
      kind: 'audioinput',
      groupId: 'group',
      toJSON: () => ({}),
    },
  ]);

  devices.dispatchEvent(new Event('devicechange'));

  expect(await screen.findByRole('option', { name: 'New microphone' })).toBeVisible();
});

it('keeps a live owned client when inline options change and uses the latest headers', async () => {
  const room = (key: string) => (
    <PersonaProvider
      clientOptions={{
        fetch: fetcher as unknown as typeof fetch,
        headers: () => ({ 'X-App-Key': key }),
        adapterFactories: { anam: () => first },
      }}
    >
      <PersonaRoom persona="demo" />
    </PersonaProvider>
  );
  const view = render(room('first'));
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });

  view.rerender(room('second'));
  await act(async () => {});

  expect(screen.getByRole('button', { name: 'End' })).toBeVisible();
  expect(first.calls).not.toContain('stop');
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
  const ends = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/end'));
  expect(ends).toHaveLength(1);
  const [, init] = ends[0] as [string, RequestInit];
  expect(new Headers(init.headers).get('X-App-Key')).toBe('second');
});

it('starts the connecting timer at zero for the next session', async () => {
  vi.useFakeTimers();
  try {
    // Anam stalls (start timeout 5 s), so the first connect counts up, then fails over.
    first = new FakeAdapter({ start: 'stall' });
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(screen.getByRole('status').textContent).toContain('3s elapsed');
    await act(() => vi.advanceTimersByTimeAsync(5000));
    fireEvent.click(screen.getByRole('button', { name: 'End' }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    first = new FakeAdapter({ start: 'stall' });

    fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    const status = screen.getByRole('status').textContent;
    await act(async () => {
      await first.stop();
      await vi.advanceTimersByTimeAsync(10000);
    });

    expect(status).toContain('0s elapsed');
  } finally {
    vi.useRealTimers();
  }
});

it('enables Interrupt only while assistant speaks and retains captions through failover', async () => {
  const onInterrupt = vi.fn();
  mount({ onInterrupt });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  const button = await screen.findByRole('button', { name: 'Interrupt' });
  expect(button).toBeDisabled();
  const turn: TranscriptEvent = {
    id: 'turn1',
    role: 'assistant',
    text: 'Hello',
    final: false,
    interrupted: false,
    provider: 'anam',
  };
  first.emit('transcript', turn);
  first.emit('speaking', { role: 'assistant', speaking: true });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  expect(first.calls).toContain('interrupt');
  expect(onInterrupt).toHaveBeenCalledOnce();
  first.emit('transcript', { ...turn, final: true, interrupted: true });
  first.emit('speaking', { role: 'assistant', speaking: false });
  await waitFor(() =>
    expect(screen.getByRole('log', { name: 'Transcript' })).toHaveTextContent('(interrupted)'),
  );
  first.emit('failure', { provider: 'anam', kind: 'simulated_failure' });
  await waitFor(() => expect(screen.getByText('Tavus')).toBeVisible());
  expect(screen.getByRole('log', { name: 'Transcript' })).toHaveTextContent('Hello');
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('supports manual switch and push to talk by button and Space without typing or repeats', async () => {
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Use push to talk' });
  await userEvent.click(screen.getByRole('button', { name: 'Use push to talk' }));
  const hold = screen.getByRole('button', { name: 'Hold to talk' });
  fireEvent.pointerDown(hold);
  fireEvent.pointerDown(hold);
  fireEvent.pointerUp(hold);
  fireEvent.keyDown(hold, { code: 'Enter', repeat: false });
  fireEvent.keyDown(hold, { code: 'Enter', repeat: true });
  fireEvent.keyUp(hold, { code: 'Enter' });
  expect(first.calls.filter((call) => call === 'mute:false')).toHaveLength(3);
  fireEvent.keyDown(window, { code: 'Space', repeat: false });
  fireEvent.keyDown(window, { code: 'Space', repeat: true });
  fireEvent.keyUp(window, { code: 'Space' });
  const input = document.createElement('input');
  document.body.append(input);
  fireEvent.keyDown(input, { code: 'Space' });
  fireEvent.keyUp(input, { code: 'Space' });
  await userEvent.click(screen.getByRole('button', { name: 'Switch provider' }));
  await waitFor(() => expect(screen.getByText('Tavus')).toBeVisible());
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('shows retry guidance when microphone access is denied', async () => {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        throw new DOMException('Denied', 'NotAllowedError');
      }),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() =>
    expect(screen.getByText(/Allow microphone access in your browser settings/)).toBeVisible(),
  );
  expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
});

it('shows an audio gesture recovery button', async () => {
  first = new FakeAdapter({ autoplayBlocked: true });
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  const button = await screen.findByRole('button', { name: 'Tap to enable audio' });
  HTMLMediaElement.prototype.play = vi.fn(async () => undefined);
  await userEvent.click(button);
  await waitFor(() => expect(screen.getByRole('button', { name: 'End' })).toBeVisible());
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('exposes session, transcript, devices, and permissions through hooks', async () => {
  function Probe() {
    const room = usePersonaSession();
    const turns = useTranscript();
    const devices = useDevices();
    const permissions = useMediaPermissions();
    return (
      <div>
        {room.state} {turns.length} {devices.microphones.length} {permissions.permissions.audio}
        <button onClick={() => void permissions.request({ audio: true, video: false })}>
          Permit
        </button>
      </div>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Probe />
    </PersonaProvider>,
  );
  expect(screen.getByText(/idle 0 0 prompt/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Permit' }));
  await waitFor(() => expect(screen.getByText(/granted/)).toBeVisible());
});

it('shows an error and Retry when the server rejects startup', async () => {
  fetcher.mockImplementation(async () => ({
    ok: false,
    status: 503,
    json: async () => ({ error: 'unavailable' }),
  }));
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible());
  expect(screen.getByText(/Could not connect/)).toBeVisible();
  fetcher.mockImplementation(async (url: string, init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () => (url.endsWith('/sessions') ? anam : answer(url, init)),
  }));
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'End' })).toBeVisible());
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('toggles camera preview, microphone, transcript and optional controls', async () => {
  const onStateChange = vi.fn();
  const onEnd = vi.fn();
  // The camera preview builds a MediaStream from clones of the camera tracks.
  vi.stubGlobal('MediaStream', ConformanceStream);
  serveCameraGrant();
  mount({
    showProviderSwitch: false,
    showInterrupt: false,
    onStateChange,
    onEnd,
    camera: 'optional',
  });
  await userEvent.click(screen.getByRole('button', { name: 'Preview camera' }));
  expect(screen.getByLabelText('Camera preview')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Mute microphone' });
  expect(screen.queryByRole('button', { name: 'Switch provider' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Interrupt' })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Mute microphone' }));
  expect(first.calls).toContain('mute:true');
  await userEvent.click(screen.getByRole('button', { name: 'Unmute microphone' }));
  await userEvent.click(screen.getByRole('button', { name: 'Turn camera on' }));
  await userEvent.click(screen.getByRole('button', { name: 'Transcript Hide' }));
  expect(screen.queryByRole('log')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Transcript Show' }));
  expect(screen.getByRole('log')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
  expect(onEnd).toHaveBeenCalledOnce();
  expect(onStateChange).toHaveBeenCalledWith('ended');
});

it('provides device selection and permission requests to a custom room', async () => {
  const device = (kind: MediaDeviceKind, id: string) =>
    ({ kind, deviceId: id, label: id, groupId: 'group', toJSON: () => ({}) }) as MediaDeviceInfo;
  vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([
    device('audioinput', 'mic1'),
    device('videoinput', 'camera1'),
    device('audiooutput', 'speaker1'),
  ]);
  function Probe() {
    const devices = useDevices();
    return (
      <div>
        <button onClick={() => void devices.requestPermissions({ audio: true, video: false })}>
          Request
        </button>
        <span>{devices.permission.audio}</span>
        <button onClick={() => void devices.setMic('mic1')}>Mic</button>
        <button onClick={() => void devices.setCamera('camera1')}>Camera</button>
        <button onClick={() => void devices.setSpeaker('speaker1')}>Speaker</button>
        <span>
          {devices.selected.mic} {devices.selected.camera} {devices.selected.speaker}
        </span>
      </div>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Probe />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Request' }));
  await waitFor(() => expect(screen.getByText('granted')).toBeVisible());
  await userEvent.click(screen.getByRole('button', { name: 'Mic' }));
  await userEvent.click(screen.getByRole('button', { name: 'Camera' }));
  await userEvent.click(screen.getByRole('button', { name: 'Speaker' }));
  expect(screen.getByText('mic1 camera1 speaker1')).toBeVisible();
});

it('reports failover details and lets Start again connect a new room', async () => {
  const onFailover = vi.fn();
  const onTranscript = vi.fn();
  const onSpeaking = vi.fn();
  mount({ onFailover, onTranscript, onSpeaking });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Switch provider' });
  first.emit('speaking', { role: 'assistant', speaking: true });
  first.emit('transcript', {
    id: 'a',
    role: 'assistant',
    text: 'Partial',
    final: false,
    interrupted: false,
    provider: 'anam',
  });
  await waitFor(() => expect(onTranscript).toHaveBeenCalled());
  expect(onSpeaking).toHaveBeenCalled();
  first.emit('failure', { provider: 'anam', kind: 'simulated_failure' });
  await waitFor(() =>
    expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({ from: 'anam', to: 'tavus' })),
  );
  await waitFor(() => expect(screen.getByText('Tavus')).toBeVisible());
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
  first = new FakeAdapter();
  second = new FakeAdapter();
  await userEvent.click(screen.getByRole('button', { name: 'Start again' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'End' })).toBeVisible());
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('renders named devices and records selection changes', async () => {
  const device = (kind: MediaDeviceKind, id: string, label: string) =>
    ({ kind, deviceId: id, label, groupId: 'g', toJSON: () => ({}) }) as MediaDeviceInfo;
  vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([
    device('audioinput', 'mic1', 'Desk mic'),
    device('videoinput', 'cam1', ''),
    device('audiooutput', 'speaker1', 'Desk speaker'),
  ]);
  mount({ camera: 'optional' });
  await waitFor(() => expect(screen.getByRole('option', { name: 'Desk mic' })).toBeInTheDocument());
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Microphone' }), 'mic1');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Camera' }), 'cam1');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Speaker' }), 'speaker1');
  expect(screen.getByRole('option', { name: 'cam1' })).toBeInTheDocument();
});

it('shows action errors and propagates session errors', async () => {
  const onError = vi.fn();
  serveCameraGrant();
  mount({ onError, camera: 'optional' });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Turn camera on' });
  vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
    new Error('camera unavailable'),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Turn camera on' }));
  await waitFor(() =>
    expect(screen.getByRole('alert')).toHaveTextContent('Could not access camera'),
  );
  first.emit('failure', { provider: 'anam', kind: 'mic_permission_denied' });
  await waitFor(() => expect(onError).toHaveBeenCalled());
});

it('shows user turns, supports permissions for video only, and rejects hooks outside provider', async () => {
  expect(() => render(<ProbeOutside />)).toThrow('PersonaProvider is required');
  function Probe() {
    const media = useMediaPermissions();
    return (
      <button onClick={() => void media.request({ audio: false, video: true })}>
        {media.permissions.video}
      </button>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Probe />
      <PersonaRoom persona="demo" />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'prompt' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'granted' })).toBeVisible());
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  first.emit('speaking', { role: 'user', speaking: true });
  first.emit('transcript', {
    id: 'user1',
    role: 'user',
    text: 'A user turn',
    final: true,
    interrupted: false,
    provider: 'anam',
  });
  await waitFor(() => expect(screen.getByRole('log')).toHaveTextContent('You: A user turn'));
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

function ProbeOutside() {
  usePersonaSession();
  return null;
}

it('constructs a client from clientOptions when none is supplied', () => {
  render(
    <PersonaProvider
      clientOptions={{
        fetch: fetcher as unknown as typeof fetch,
        adapterFactories: { anam: () => first, tavus: () => second },
      }}
    >
      <PersonaRoom persona="demo" />
    </PersonaProvider>,
  );
  expect(screen.getByRole('button', { name: 'Start' })).toBeVisible();
});

it('converts an unexpected client failure into a visible connect error', async () => {
  const broken = {
    ...client,
    connect: async () => {
      throw new Error('unexpected');
    },
    listDevices: async () => [],
    onDeviceChange: () => () => undefined,
  } as unknown as PersonaClient;
  render(
    <PersonaProvider client={broken}>
      <PersonaRoom persona="demo" />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Could not connect');
  expect(alert).not.toHaveTextContent('connect_error');
  expect(alert).toHaveAttribute('data-code', 'connect_error');
});

it('shows a neutral connection status before the server chooses Tavus', async () => {
  let resolveGrant: (grant: Response) => void = () => undefined;
  fetcher.mockImplementationOnce(
    () => new Promise<Response>((resolve) => (resolveGrant = resolve)),
  );
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(fetcher).toHaveBeenCalled());
  expect(screen.getByRole('status')).toHaveTextContent('Connecting…');
  resolveGrant(Response.json({ ...tavus, attempt: 1, remaining: ['anam'] }));
  await userEvent.click(await screen.findByRole('button', { name: 'End' }));
});

it('keeps the permission prompt visible while the browser is deciding', async () => {
  let rejectPermission: (reason: unknown) => void = () => undefined;
  vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(
    () =>
      new Promise<MediaStream>((_resolve, reject) => {
        rejectPermission = reject;
      }),
  );
  const createSession = vi.fn(async () => customerGrant());
  mount({ persona: undefined, createSession });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  expect(createSession).not.toHaveBeenCalled();
  await act(async () => rejectPermission(new DOMException('Denied', 'NotAllowedError')));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible());
  expect(screen.getByRole('alert')).toHaveTextContent('Microphone permission denied');
  expect(createSession).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(first.contexts).toHaveLength(0);
});

it.each([false, true])(
  'measures and releases the prejoin microphone analyser after a start error=%s',
  async (failed) => {
    const disconnect = vi.fn();
    const close = vi.fn(async () => undefined);
    const original = globalThis.AudioContext;
    const AudioContextFake = class {
      createAnalyser() {
        return { fftSize: 128, getByteTimeDomainData: (samples: Uint8Array) => samples.fill(192) };
      }
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect };
      }
      close = close;
    };
    Object.defineProperty(globalThis, 'AudioContext', {
      configurable: true,
      value: AudioContextFake,
    });
    const view = mount();
    if (failed) {
      fetcher.mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: 'unavailable' }),
      });
      await userEvent.click(screen.getByRole('button', { name: 'Start' }));
      await screen.findByRole('button', { name: 'Retry' });
    }
    await userEvent.click(screen.getByRole('button', { name: 'Test microphone' }));
    await waitFor(() =>
      expect(screen.getByRole('meter', { name: 'Microphone level' })).toHaveAttribute(
        'aria-valuenow',
        '50',
      ),
    );
    view.unmount();
    expect(disconnect).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: original });
  },
);

it('reopens the level meter on the retry screen after it was on before a failed start', async () => {
  const contexts: Array<{ close: ReturnType<typeof vi.fn> }> = [];
  const original = globalThis.AudioContext;
  Object.defineProperty(globalThis, 'AudioContext', {
    configurable: true,
    value: class {
      close = vi.fn(async () => undefined);
      constructor() {
        contexts.push(this);
      }
      createAnalyser() {
        return { fftSize: 128, getByteTimeDomainData: (samples: Uint8Array) => samples.fill(192) };
      }
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
    },
  });
  const view = mount();
  await userEvent.click(screen.getByRole('button', { name: 'Test microphone' }));
  await waitFor(() => expect(contexts).toHaveLength(1));
  fetcher.mockResolvedValueOnce({
    ok: false,
    status: 503,
    json: async () => ({ error: 'unavailable' }),
  });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Retry' });
  expect(contexts[0]?.close).toHaveBeenCalled();
  expect(screen.getByRole('meter', { name: 'Microphone level' })).toHaveAttribute(
    'aria-valuenow',
    '0',
  );

  await userEvent.click(screen.getByRole('button', { name: 'Test microphone' }));

  await waitFor(() => expect(contexts).toHaveLength(2));
  await waitFor(() =>
    expect(screen.getByRole('meter', { name: 'Microphone level' })).toHaveAttribute(
      'aria-valuenow',
      '50',
    ),
  );
  view.unmount();
  expect(contexts[1]?.close).toHaveBeenCalled();
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: original });
});

it('explains denied microphone access during the prejoin level test', async () => {
  vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
    new DOMException('Denied', 'NotAllowedError'),
  );
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Test microphone' }));
  await waitFor(() =>
    expect(screen.getByRole('alert')).toHaveTextContent('Microphone permission denied'),
  );
});

it('shows a failover overlay until the next provider is live and tracks a manual return', async () => {
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Switch provider' });
  let release: (value: {
    ok: boolean;
    status: number;
    json: () => Promise<SessionGrant>;
  }) => void = () => undefined;
  fetcher.mockImplementation((url: string, init?: RequestInit) =>
    url.endsWith('/failover')
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve({ ok: true, status: 200, json: async () => answer(url, init) }),
  );
  first.emit('failure', { provider: 'anam', kind: 'provider_crash' });
  await waitFor(() => expect(screen.getByText('Switching to Tavus…')).toBeVisible());
  expect(screen.getByText(/Anam → Tavus/)).toBeVisible();
  release({ ok: true, status: 200, json: async () => tavus });
  await waitFor(() => expect(screen.getByText('Tavus')).toBeVisible());
  first = new FakeAdapter();
  fetcher.mockImplementation(async (url: string, init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () => (url.endsWith('/failover') ? { ...anam, attempt: 3 } : answer(url, init)),
  }));
  await userEvent.click(screen.getByRole('button', { name: 'Switch provider' }));
  await waitFor(() => expect(screen.getByText('Anam')).toBeVisible());
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('hides Switch provider until a failover leaves another provider to switch to', async () => {
  fetcher.mockImplementation(async (url: string, init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith('/failover')
        ? tavus
        : url.endsWith('/sessions')
          ? { ...anam, remaining: [] }
          : answer(url, init),
  }));
  mount({ showProviderSwitch: true });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  expect(screen.queryByRole('button', { name: 'Switch provider' })).not.toBeInTheDocument();

  first.emit('failure', { provider: 'anam', kind: 'simulated_failure' });

  await waitFor(() => expect(screen.getByText('Tavus')).toBeVisible());
  expect(screen.getByRole('button', { name: 'Switch provider' })).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('keeps Switch provider on the last fallback, to return to the first provider', async () => {
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Switch provider' }));

  await waitFor(() => expect(screen.getByText('Tavus')).toBeVisible());

  expect(screen.getByRole('button', { name: 'Switch provider' })).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('supports initial push to talk mode, audio scroll, and control failures', async () => {
  const scroll = vi.fn();
  HTMLElement.prototype.scrollIntoView = scroll;
  mount({ initialInputMode: 'push_to_talk' });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Hold to talk' });
  first.emit('transcript', {
    id: 'a',
    role: 'assistant',
    text: 'Hello',
    final: true,
    interrupted: false,
    provider: 'anam',
  });
  await waitFor(() => expect(scroll).toHaveBeenCalled());
  vi.spyOn(first, 'setMicMuted').mockImplementation(() => {
    throw new Error('mute failed');
  });
  await userEvent.click(screen.getByRole('button', { name: 'Mute microphone' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('mute failed'));
  await userEvent.click(screen.getByRole('button', { name: 'Use hands free' }));
  expect(screen.getByRole('button', { name: 'Use push to talk' })).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
  delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

it('cancels a connect in progress on end and on unmount, ending the server session', async () => {
  first = new FakeAdapter({ start: 'stall' });
  const errors: string[] = [];
  function Probe() {
    const room = usePersonaSession();
    const { onError } = room;
    useEffect(() => onError((value) => errors.push(value.code)), [onError]);
    return (
      <div>
        <span data-testid="state">{room.state}</span>
        <button onClick={() => void room.connect('demo')}>Connect</button>
        <button onClick={() => void room.end()}>Cancel</button>
      </div>
    );
  }
  const view = render(
    <PersonaProvider client={client}>
      <Probe />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(first.calls).toContain('start'));
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ended'));
  expect(errors).toEqual([]);
  expect(first.calls).toContain('stop');
  await waitFor(() =>
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/end'))).toHaveLength(1),
  );
  first = new FakeAdapter({ start: 'stall' });
  await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(first.calls).toContain('start'));
  view.unmount();
  await waitFor(() => expect(first.calls).toContain('stop'));
  expect(errors).toEqual([]);
});

it('shows Could not connect when every provider fails during startup', async () => {
  first = new FakeAdapter({ start: 'failure' });
  fetcher.mockImplementation(async (url: string) => ({
    ok: !url.endsWith('/failover'),
    status: url.endsWith('/failover') ? 409 : 200,
    json: async () =>
      url.endsWith('/failover')
        ? { detail: { error: 'no_provider_left' } }
        : url.endsWith('/sessions')
          ? anam
          : { ok: true },
  }));
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible());
  expect(screen.getAllByText(/Could not connect/).length).toBeGreaterThan(0);
  expect(screen.queryByText(/Allow microphone access/)).toBeNull();
});

it('documents supported hook connection fields', () => {
  const docs = readFileSync('../../website/app/docs/react/page.mdx', 'utf8');
  expect(docs).not.toMatch(/connect\([^\n]*\boptions\b/);
  expect(docs).toContain('connect({ createSession, inputMode, devices, container })');
});

it('can cancel while creation is pending', async () => {
  mount({ createSession: () => new Promise(() => undefined) });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByText('Connecting…');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await screen.findByRole('button', { name: 'Start again' });
  expect(
    client.devices
      .getStream()
      ?.getAudioTracks()
      .every((track) => track.readyState === 'ended') ?? true,
  ).toBe(true);
});
it('keeps a newly mounted room live when an older End finishes in Strict Mode', async () => {
  const mountRoom = () =>
    render(
      <StrictMode>
        <PersonaProvider client={client}>
          <PersonaRoom persona="demo" />
        </PersonaProvider>
      </StrictMode>,
    );
  const view = mountRoom();
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  const oldTrack = client.devices.getStream()?.getAudioTracks()[0];
  let finish: (response: Response) => void = () => undefined;
  fetcher.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  view.unmount();
  first = new FakeAdapter();
  mountRoom();
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  const newTrack = client.devices.getStream()?.getAudioTracks()[0];
  await act(async () => finish(new Response(null, { status: 204 })));
  expect(oldTrack?.readyState).toBe('ended');
  expect(newTrack?.readyState).toBe('live');
});
it('shows in-call device choices and distinguishes preview from sharing', async () => {
  vi.stubGlobal('MediaStream', ConformanceStream);
  serveCameraGrant();
  mount({ camera: 'optional' });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  fireEvent.click(screen.getByText('Devices', { exact: true }));
  expect(screen.getByRole('combobox', { name: 'Camera' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Turn camera on' }));
  expect(await screen.findByText('Camera preview only')).toBeVisible();
});

it('continues replacing a live connection when one state callback throws and the old End fails', async () => {
  const nextState = vi.fn();
  const observer = vi.fn((state: string) => {
    if (state === 'requesting_permissions' && observer.mock.calls.length > 1)
      throw new Error('observer');
  });
  function Replace() {
    const room = usePersonaSession();
    const { onStateChange } = room;
    useEffect(() => onStateChange(nextState), [onStateChange]);
    return <button onClick={() => void room.connect('demo')}>Replace call</button>;
  }
  render(
    <PersonaProvider client={client}>
      <Replace />
      <PersonaRoom persona="demo" onStateChange={observer} />
    </PersonaProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  const old = first;
  fetcher.mockRejectedValueOnce(new Error('end response lost'));
  first = new FakeAdapter();
  fireEvent.click(screen.getByRole('button', { name: 'Replace call' }));
  await waitFor(() => expect(first.calls).toContain('start'));
  expect(old.calls).toContain('stop');
  expect(nextState).toHaveBeenCalledWith('live');
});
it('uses a primary accent with at least 4.5:1 white text contrast in both themes', () => {
  const css = readFileSync('src/styles.css', 'utf8');
  const accents = [...css.matchAll(/--psdk-accent: #([a-f0-9]{6});/gi)];
  expect(accents).toHaveLength(2);
  for (const [, color = ''] of accents) {
    const [red = 0, green = 0, blue = 0] = (color.match(/../g) ?? []).map((hex) => {
      const channel = Number.parseInt(hex, 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    expect(1.05 / (luminance + 0.05)).toBeGreaterThanOrEqual(4.5);
  }
  expect(css).toContain('color: var(--psdk-accent-fg, white)');
});
it('replaces an active prejoin camera preview when the device selection changes', async () => {
  vi.stubGlobal('MediaStream', ConformanceStream);
  serveCameraGrant();
  vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([
    { kind: 'videoinput', deviceId: 'external', label: 'External camera' } as MediaDeviceInfo,
  ]);
  const view = mount({ camera: 'optional' });
  fireEvent.click(screen.getByRole('button', { name: 'Preview camera' }));
  const preview = await screen.findByLabelText<HTMLVideoElement>('Camera preview');
  await waitFor(() => expect(preview.srcObject).toBeInstanceOf(ConformanceStream));
  const previous = (preview.srcObject as MediaStream).getVideoTracks()[0];
  fireEvent.change(screen.getByRole('combobox', { name: 'Camera' }), {
    target: { value: 'external' },
  });
  await waitFor(() =>
    expect(vi.mocked(navigator.mediaDevices.getUserMedia)).toHaveBeenLastCalledWith({
      audio: false,
      video: { deviceId: { exact: 'external' } },
    }),
  );
  await waitFor(() =>
    expect((preview.srcObject as MediaStream).getVideoTracks()[0]).not.toBe(previous),
  );
  expect(previous?.readyState).toBe('ended');
  view.unmount();
});
it('tells the user when the avatar receives the camera, and when it stops', async () => {
  vi.stubGlobal('MediaStream', ConformanceStream);
  serveCameraGrant(true);
  let report: (shared: boolean) => void = () => undefined;
  first = Object.assign(new FakeAdapter(), {
    onCameraSharing: (callback: (shared: boolean) => void) => {
      report = callback;
      return () => undefined;
    },
  });
  mount({ camera: 'optional' });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Turn camera on' }));
  await screen.findByText('Camera preview only');
  act(() => report(true));
  expect(screen.getByText('Camera shared with avatar')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
  expect(await screen.findByText('Camera off')).toBeVisible();
});
it('shows the camera as off again when it cannot be opened', async () => {
  vi.stubGlobal('MediaStream', ConformanceStream);
  serveCameraGrant();
  mount({ camera: 'optional' });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  const toggle = await screen.findByRole('button', { name: 'Turn camera on' });
  vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(new Error('in use'));
  fireEvent.click(toggle);
  expect(await screen.findByText('Could not access camera')).toBeVisible();
  expect(screen.getByText('Camera off')).toBeVisible();
});

it('names the devices once permission is given', async () => {
  const mic = (label: string) =>
    ({ kind: 'audioinput', deviceId: label ? 'usb' : '', label }) as MediaDeviceInfo;
  vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([mic('')]);
  mount();
  await act(async () => {});
  vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([mic('USB headset')]);
  fireEvent.click(screen.getByRole('button', { name: 'Test microphone' }));
  expect(await screen.findByRole('option', { name: 'USB headset' })).toBeInTheDocument();
});
it('calls onEnd although the server confirms late', async () => {
  const onEnd = vi.fn();
  mount({ onEnd });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  const end = await screen.findByRole('button', { name: 'End' });
  fetcher.mockRejectedValueOnce(new Error('end timed out'));
  fireEvent.click(end);
  await waitFor(() => expect(onEnd).toHaveBeenCalledOnce());
});

it('calls onEnd once however often End is pressed', async () => {
  const onEnd = vi.fn();
  mount({ onEnd });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  const end = await screen.findByRole('button', { name: 'End' });
  fireEvent.click(end);
  fireEvent.click(end);
  await waitFor(() => expect(onEnd).toHaveBeenCalled());
  await act(async () => {});
  expect(onEnd).toHaveBeenCalledOnce();
});
