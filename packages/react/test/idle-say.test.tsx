/** Idle detection and `say` in the React package. */
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  FakeAdapter,
  PersonaClient,
  type IdleEvent,
  type PersonaSession,
  type SessionGrant,
} from '@ixylor/persona';
import { PersonaProvider, PersonaRoom, usePersonaSession } from '../src';
import { answer } from './turn-answer';

const grant: SessionGrant = {
  session_id: 'ps_idle_react',
  persona: 'demo',
  provider: 'anam',
  attempt: 1,
  remaining: [],
  credentials: { type: 'anam', session_token: 'fake' },
  client_config: {
    start_timeout_ms: 5000,
    media_stall_ms: 10000,
    input_mode: 'hands_free',
    camera_to_provider: false,
  },
};
let adapter: FakeAdapter;
let client: PersonaClient;
beforeEach(() => {
  adapter = new FakeAdapter();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => ({
        getTracks: () => [],
        getAudioTracks: () => [{ stop: () => undefined }],
        getVideoTracks: () => [],
        clone() {
          return this;
        },
      }),
      enumerateDevices: async () => [],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
    const body: unknown = url.endsWith('/sessions')
      ? grant
      : url.endsWith('/turn')
        ? answer(url, init)
        : { ok: true };
    return { ok: true, status: 200, json: async () => body } as Response;
  };
  client = new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => adapter },
  });
});
afterEach(cleanup);

/** The session of the page, to report what the server would. */
let live: PersonaSession | null;
let say: (text: string) => Promise<boolean>;
function Watch() {
  const room = usePersonaSession();
  useEffect(() => {
    live = room.session;
    say = room.say;
  });
  return null;
}
const report = (event: IdleEvent) =>
  act(() => {
    (live as unknown as { events: { emit(name: string, value: IdleEvent): void } }).events.emit(
      'idle',
      event,
    );
  });
async function start(onIdle?: (event: IdleEvent) => void): Promise<void> {
  render(
    <PersonaProvider client={client}>
      <Watch />
      <PersonaRoom persona="demo" onIdle={onIdle} />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(live?.getState()).toBe('live'));
}

it('passes idle events on and shows when the call is about to end', async () => {
  const seen: string[] = [];
  await start((event) => seen.push(event.state));
  report({ state: 'idle', ends_in_seconds: null });
  expect(screen.queryByText(/still there/)).toBeNull();
  report({ state: 'idle', ends_in_seconds: 120 });
  expect(screen.getByText(/still there/)).toBeInTheDocument();
  report({ state: 'active', ends_in_seconds: null });
  expect(screen.queryByText(/still there/)).toBeNull();
  expect(seen).toEqual(['idle', 'idle', 'active']);
});

it('passes network and time-limit events on and uses the room labels', async () => {
  const onNetwork = vi.fn();
  const onEndingSoon = vi.fn();
  render(
    <PersonaProvider client={client}>
      <Watch />
      <PersonaRoom
        persona="demo"
        onNetwork={onNetwork}
        onEndingSoon={onEndingSoon}
        labels={{ networkLost: 'Connection paused', endingSoon: 'Time nearly up' }}
      />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(live?.getState()).toBe('live'));
  const lost = { state: 'lost', side: 'user' };
  const ending = { ends_in_seconds: 20 };
  const events = (live as unknown as { events: { emit(name: string, value: object): void } })
    .events;
  act(() => {
    events.emit('network', lost);
    events.emit('ending_soon', ending);
  });
  expect(onNetwork).toHaveBeenCalledWith(lost);
  expect(onEndingSoon).toHaveBeenCalledWith(ending);
  expect(screen.getByText('Connection paused')).toBeInTheDocument();
  expect(screen.getByText('Time nearly up')).toBeInTheDocument();
  act(() => events.emit('network', { state: 'back', side: 'user' }));
  expect(screen.queryByText('Connection paused')).toBeNull();
});

it('says why the call ended, and forgets it for the next call', async () => {
  await start();
  report({ state: 'ended', ends_in_seconds: 0 });
  await act(async () => {
    await live?.end();
  });
  expect(screen.getByText(/nobody was speaking/)).toBeInTheDocument();
  adapter = new FakeAdapter();
  await userEvent.click(screen.getByRole('button', { name: 'Start again' }));
  await waitFor(() => expect(live?.getState()).toBe('live'));
  await act(async () => {
    await live?.end();
  });
  expect(screen.getByText('Session ended')).toBeInTheDocument();
  expect(screen.queryByText(/nobody was speaking/)).toBeNull();
});

it('has the avatar say the words of the application', async () => {
  render(
    <PersonaProvider client={client}>
      <Watch />
    </PersonaProvider>,
  );
  expect(await say('Hello?')).toBe(false);
  cleanup();
  await start();
  await act(async () => {
    expect(await say('Hello?')).toBe(true);
  });
  expect(adapter.calls).toContain('say:Hello?');
  expect(screen.getByText('Hello?')).toBeInTheDocument();
});
