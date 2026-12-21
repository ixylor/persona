/**
 * Review 2 findings, React: N5 (initial mode before creation), N7 (no leaked mic or camera),
 * N14 (keyboard holds release reliably, Space keeps native controls), N22 (prejoin devices).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FakeAdapter, PersonaClient, type SessionGrant } from '@ixylor/persona';
import { PersonaProvider, PersonaRoom, usePersonaSession } from '../src';
import { answer } from './turn-answer';

const grant: SessionGrant = {
  session_id: 'ps_review2_react',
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
/** A media track that records whether it was stopped. */
class Track {
  static all: Track[] = [];
  stopped = false;
  constructor(
    readonly kind: 'audio' | 'video',
    private readonly deviceId?: string,
  ) {
    Track.all.push(this);
  }
  get readyState(): MediaStreamTrackState {
    return this.stopped ? 'ended' : 'live';
  }
  getSettings(): MediaTrackSettings {
    return { deviceId: this.deviceId };
  }
  stop(): void {
    this.stopped = true;
  }
  clone(): Track {
    return new Track(this.kind, this.deviceId);
  }
}
class Stream {
  constructor(private tracks: Track[] = []) {}
  getTracks(): Track[] {
    return [...this.tracks];
  }
  getAudioTracks(): Track[] {
    return this.tracks.filter((track) => track.kind === 'audio');
  }
  getVideoTracks(): Track[] {
    return this.tracks.filter((track) => track.kind === 'video');
  }
  addTrack(track: Track): void {
    this.tracks.push(track);
  }
  removeTrack(track: Track): void {
    this.tracks = this.tracks.filter((item) => item !== track);
  }
  clone(): Stream {
    return new Stream(this.tracks.map((track) => track.clone()));
  }
}
let adapter: FakeAdapter;
let client: PersonaClient;
let creates: Array<Record<string, unknown>>;
let getUserMedia: ReturnType<typeof vi.fn>;
let failCreate: boolean;
beforeEach(() => {
  Track.all = [];
  adapter = new FakeAdapter();
  creates = [];
  failCreate = false;
  Object.defineProperty(globalThis, 'MediaStream', { configurable: true, value: Stream });
  getUserMedia = vi.fn(async (constraints: { audio: unknown; video: unknown }) => {
    const tracks: Track[] = [];
    if (constraints.audio) {
      const selected = constraints.audio as { deviceId?: { exact?: string } };
      tracks.push(new Track('audio', selected.deviceId?.exact));
    }
    if (constraints.video) tracks.push(new Track('video'));
    return new Stream(tracks);
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: vi.fn(async () => [
        { kind: 'audioinput', deviceId: 'mic-2', label: 'Desk mic', groupId: '' },
      ]),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      unknown
    >;
    if (url.endsWith('/sessions')) {
      creates.push(body);
      if (failCreate)
        return { ok: false, status: 503, json: async () => ({ detail: { error: 'x' } }) };
      const mode = body.input_mode === 'push_to_talk' ? 'push_to_talk' : 'hands_free';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ...grant,
          client_config: { ...grant.client_config, input_mode: mode },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => answer(url, init) };
  });
  client = new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => adapter, tavus: () => new FakeAdapter() },
  });
});
afterEach(() => cleanup());

function mount(props: Partial<React.ComponentProps<typeof PersonaRoom>> = {}) {
  return render(
    <PersonaProvider client={client}>
      <PersonaRoom persona="demo" {...props} />
      <button type="button">Other control</button>
    </PersonaProvider>,
  );
}

it('N5: creates the session in push to talk and never opens the mic before a hold', async () => {
  mount({ initialInputMode: 'push_to_talk' });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Hold to talk' });
  expect(creates[0]).toMatchObject({ input_mode: 'push_to_talk' });
  expect(adapter.contexts[0]?.micMuted).toBe(true);
  expect(adapter.calls).not.toContain('mute:false');
});

it('N7: a failed start releases the microphone it opened', async () => {
  failCreate = true;
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Retry' });
  const mics = Track.all.filter((track) => track.kind === 'audio');
  expect(mics.length).toBeGreaterThan(0);
  expect(mics.every((track) => track.stopped)).toBe(true);
});

it('N7: turning the prejoin camera off stops it and its preview clone', async () => {
  mount({ camera: 'optional' });
  await userEvent.click(screen.getByRole('button', { name: 'Preview camera' }));
  await screen.findByRole('button', { name: 'Turn camera off' });
  expect(Track.all.filter((track) => track.kind === 'video').length).toBeGreaterThanOrEqual(2);
  await userEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
  await screen.findByRole('button', { name: 'Preview camera' });
  expect(Track.all.filter((track) => track.kind === 'video').every((track) => track.stopped)).toBe(
    true,
  );
});

it('N7: unmounting the room releases a prejoin camera and microphone', async () => {
  const view = mount({ camera: 'optional' });
  await userEvent.click(screen.getByRole('button', { name: 'Preview camera' }));
  await screen.findByRole('button', { name: 'Turn camera off' });
  view.unmount();
  await waitFor(() => expect(Track.all.every((track) => track.stopped)).toBe(true));
});

async function live(): Promise<HTMLElement> {
  mount({ initialInputMode: 'push_to_talk' });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  const hold = await screen.findByRole('button', { name: 'Hold to talk' });
  adapter.calls.length = 0;
  return hold;
}

it('N14: Enter released after focus moved still ends the hold', async () => {
  const hold = await live();
  fireEvent.keyDown(hold, { code: 'Enter' });
  expect(hold).toHaveAttribute('aria-pressed', 'true');
  fireEvent.keyUp(window, { code: 'Enter' });
  expect(hold).toHaveAttribute('aria-pressed', 'false');
  expect(adapter.calls).toEqual(['mute:false', 'mute:true']);
});

it('N14: moving focus away from the talk button ends a keyboard hold', async () => {
  const hold = await live();
  fireEvent.keyDown(hold, { code: 'Enter' });
  fireEvent.blur(hold);
  expect(hold).toHaveAttribute('aria-pressed', 'false');
});

it('N14: Space on another button keeps its native action and starts no hold', async () => {
  const hold = await live();
  const other = screen.getByRole('button', { name: 'Other control' });
  fireEvent.keyDown(other, { code: 'Space' });
  expect(hold).toHaveAttribute('aria-pressed', 'false');
  expect(adapter.calls).toEqual([]);
  fireEvent.keyDown(hold, { code: 'Space' });
  expect(hold).toHaveAttribute('aria-pressed', 'true');
  fireEvent.keyUp(window, { code: 'Space' });
});

it('N14: assistive-technology activation toggles a hold', async () => {
  const hold = await live();
  fireEvent.click(hold, { detail: 0 });
  expect(hold).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(hold, { detail: 0 });
  expect(hold).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(hold, { detail: 1 }); // a pointer click is handled by pointer events
  expect(hold).toHaveAttribute('aria-pressed', 'false');
});

it('N22: the microphone chosen before joining is the one acquired and used', async () => {
  mount();
  const select = await screen.findByRole('combobox', { name: 'Microphone' });
  await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(2));
  await userEvent.selectOptions(select, 'mic-2');
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'End' });
  expect(getUserMedia).toHaveBeenCalledWith(
    expect.objectContaining({ audio: { deviceId: { exact: 'mic-2' } } }),
  );
});

function Reconnect() {
  const { connect } = usePersonaSession();
  return (
    <button type="button" onClick={() => void connect('demo')}>
      Reconnect
    </button>
  );
}

it('N22: a new session starts with the mic button showing unmuted', async () => {
  render(
    <PersonaProvider client={client}>
      <PersonaRoom persona="demo" />
      <Reconnect />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Mute microphone' }));
  await screen.findByRole('button', { name: 'Unmute microphone' });
  await userEvent.click(screen.getByRole('button', { name: 'End' }));
  await screen.findByText('Session ended');
  await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
  // The new session's mic is on, and the button says so.
  await screen.findByRole('button', { name: 'Mute microphone' });
  expect(adapter.calls.filter((call) => call === 'mute:true')).toHaveLength(1);
});
