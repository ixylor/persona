import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ConformanceStream,
  ConformanceTrack,
} from '../../client/test/conformance/adapter.conformance';
import { answer } from './turn-answer';
import { FakeAdapter, PersonaClient, type SessionGrant } from '@ixylor/persona';
import { PersonaProvider, PersonaRoom, usePersonaSession } from '../src';

function grant(config: Partial<SessionGrant['client_config']> = {}): SessionGrant {
  return {
    session_id: 'ps_' + 'd'.repeat(26),
    persona: 'demo',
    provider: 'tavus',
    attempt: 1,
    remaining: [],
    client_token: 'd'.repeat(43),
    max_session_seconds: 900,
    deadline_at: new Date(Date.now() + 900_000).toISOString(),
    credentials: {
      type: 'tavus',
      conversation_id: 'fake',
      room_url: 'https://daily.invalid',
      meeting_token: 'fake',
    },
    client_config: {
      start_timeout_ms: 5000,
      media_stall_ms: 10000,
      input_mode: 'hands_free',
      camera_to_provider: true,
      ptt: {},
      ...config,
    },
  };
}
let adapter: FakeAdapter;
let fetcher: ReturnType<typeof vi.fn>;
let getUserMedia: ReturnType<
  typeof vi.fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>
>;
let client: PersonaClient;
beforeEach(() => {
  ConformanceTrack.all.length = 0;
  adapter = new FakeAdapter();
  vi.stubGlobal('MediaStream', ConformanceStream);
  getUserMedia = vi.fn(async ({ audio, video }: MediaStreamConstraints) => {
    const tracks: ConformanceTrack[] = [];
    if (audio) tracks.push(new ConformanceTrack('audio'));
    if (video) tracks.push(new ConformanceTrack('video'));
    return new ConformanceStream(tracks) as unknown as MediaStream;
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  fetcher = vi.fn(async (url: string, init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () => answer(url, init),
  }));
  client = new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { tavus: () => adapter, anam: () => new FakeAdapter() },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function mount(props: Partial<React.ComponentProps<typeof PersonaRoom>>) {
  return render(
    <PersonaProvider client={client}>
      <PersonaRoom {...props} />
    </PersonaProvider>,
  );
}
const askedForVideo = (): boolean =>
  getUserMedia.mock.calls.some(([constraints]) => Boolean(constraints.video));

it('creates no session when a required camera is refused, and explains why', async () => {
  getUserMedia.mockImplementation(async ({ audio, video }: MediaStreamConstraints) => {
    if (video) throw new DOMException('Denied', 'NotAllowedError');
    return new ConformanceStream(
      audio ? [new ConformanceTrack('audio')] : [],
    ) as unknown as MediaStream;
  });
  const createSession = vi.fn(async () => grant({ camera: 'required' }));
  mount({ createSession, camera: 'required' });
  expect(
    screen.getByText('Choose your devices, then allow microphone and camera access to begin.'),
  ).toBeVisible();

  await userEvent.click(screen.getByRole('button', { name: 'Start' }));

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveAttribute('data-code', 'camera_permission_denied');
  expect(alert).toHaveTextContent('Camera permission denied.');
  expect(screen.getByText(/Allow camera access in your browser settings/)).toBeVisible();
  expect(createSession).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(adapter.calls).not.toContain('start');
  expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
});

it('asks for the microphone and a required camera before creating the session', async () => {
  let allow = (): void => undefined;
  const pending = new Promise<void>((resolve) => {
    allow = resolve;
  });
  const createSession = vi.fn(async () => grant({ camera: 'required' }));
  const open = getUserMedia.getMockImplementation();
  if (!open) throw new Error('getUserMedia fake missing');
  getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) => {
    if (constraints.video) await pending;
    return open(constraints);
  });
  mount({ createSession, camera: 'required' });

  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  expect(await screen.findByRole('status')).toHaveTextContent(/^Allow microphone and camera/);
  expect(createSession).not.toHaveBeenCalled();
  allow();

  await screen.findByRole('button', { name: 'End' });
  expect(getUserMedia).toHaveBeenCalledBefore(createSession);
  expect(adapter.contexts[0]).toMatchObject({ cameraEnabled: true, cameraToProvider: true });
  expect(screen.getByRole('button', { name: 'Turn camera off' })).toBeVisible();
  expect(screen.getByLabelText('Camera preview')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
  expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
});

it('never shows camera controls or opens the camera by default', async () => {
  const createSession = vi.fn(async () => grant({ camera: 'optional' }));
  mount({ createSession });
  expect(screen.queryByRole('button', { name: 'Preview camera' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'Camera' })).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });

  expect(screen.queryByRole('button', { name: 'Turn camera on' })).toBeNull();
  expect(askedForVideo()).toBe(false);
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('starts an optional camera only when the user turned it on before joining', async () => {
  const createSession = vi.fn(async () => grant({ camera: 'optional' }));
  mount({ createSession, camera: 'optional' });
  await userEvent.click(screen.getByRole('button', { name: 'Preview camera' }));
  await screen.findByRole('button', { name: 'Turn camera off' });
  expect(screen.getByLabelText('Camera preview')).toBeVisible();

  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });

  expect(adapter.contexts[0]?.cameraEnabled).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
  await screen.findByRole('button', { name: 'Turn camera on' });
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('starts an optional camera off and lets the user enable it in the call', async () => {
  const createSession = vi.fn(async () => grant({ camera: 'optional' }));
  mount({ createSession, camera: 'optional' });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  expect(adapter.contexts[0]?.cameraEnabled).toBe(false);
  expect(askedForVideo()).toBe(false);

  await userEvent.click(screen.getByRole('button', { name: 'Turn camera on' }));

  await screen.findByRole('button', { name: 'Turn camera off' });
  expect(adapter.calls).toContain('camera:true');
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('names the cameras once one was allowed', async () => {
  const camera = (label: string) =>
    ({ kind: 'videoinput', deviceId: label ? 'usb' : '', label }) as MediaDeviceInfo;
  vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([camera('')]);
  mount({ createSession: vi.fn(async () => grant({ camera: 'optional' })), camera: 'optional' });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([camera('USB camera')]);
  await userEvent.click(screen.getByRole('button', { name: 'Turn camera on' }));
  expect(await screen.findByRole('option', { name: 'USB camera', hidden: true })).toBeTruthy();
});

it('hides the in-call camera toggle when the grant turns the camera off', async () => {
  const createSession = vi.fn(async () => grant({ camera: 'off', camera_to_provider: false }));
  mount({ createSession, camera: 'optional' });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  expect(screen.queryByRole('button', { name: 'Turn camera on' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
});

it('shows a readable error when the prejoin camera cannot be found', async () => {
  getUserMedia.mockRejectedValueOnce(new DOMException('None', 'NotFoundError'));
  mount({ persona: 'demo', camera: 'optional' });
  await userEvent.click(screen.getByRole('button', { name: 'Preview camera' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('No matching camera was found.');
  expect(screen.getByRole('button', { name: 'Preview camera' })).toBeVisible();
});

it('exposes camera pre-flight and the brain mode to custom rooms', async () => {
  const createSession = vi.fn(async () => grant({ camera: 'required', brain_mode: 'provider' }));
  function Controls() {
    const { prepareMicrophone, prepareCamera, releaseCamera, connect, end, brainMode } =
      usePersonaSession();
    const begin = async () => {
      await prepareMicrophone();
      await prepareCamera();
      await connect({ grant: await createSession() });
    };
    return (
      <>
        <button onClick={() => void begin()}>Start custom</button>
        <button onClick={() => void end()}>End custom</button>
        <button onClick={releaseCamera}>Camera off</button>
        <output>{brainMode ?? 'none'}</output>
      </>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Controls />
    </PersonaProvider>,
  );
  expect(screen.getByRole('status')).toHaveTextContent('none');
  await userEvent.click(screen.getByRole('button', { name: 'Start custom' }));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('provider'));
  expect(adapter.contexts[0]?.cameraEnabled).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'End custom' }));
  await userEvent.click(screen.getByRole('button', { name: 'Camera off' }));
  expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
});

it('releases a prepared camera when a custom room ends before connecting', async () => {
  function Controls() {
    const { prepareCamera, end } = usePersonaSession();
    return (
      <>
        <button onClick={() => void prepareCamera()}>Camera</button>
        <button onClick={() => void end()}>Cancel</button>
      </>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Controls />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Camera' }));
  await waitFor(() => expect(ConformanceTrack.all).toHaveLength(1));
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
});
