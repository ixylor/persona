/**
 * Review 3 findings, React: R6 (Talk disabled while the avatar greets), R11 (observers see
 * the initial connection), R18 (next provider from the grant), R22 (Escape cancels a hold).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FakeAdapter, PersonaClient, type SessionGrant, type TurnEvent } from '@ixylor/persona';
import { PersonaProvider, PersonaRoom, usePersonaSession } from '../src';
import { answer } from './turn-answer';

const grant: SessionGrant = {
  session_id: 'ps_review3_react',
  persona: 'demo',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  credentials: { type: 'anam', session_token: 'fake' },
  client_config: {
    start_timeout_ms: 5000,
    media_stall_ms: 10000,
    input_mode: 'push_to_talk',
    camera_to_provider: false,
  },
};
const tavusGrant = {
  ...grant,
  provider: 'tavus',
  attempt: 2,
  remaining: [],
  credentials: { type: 'tavus', conversation_id: 'c', room_url: 'https://x/c', meeting_token: 'm' },
};
let adapters: { anam: () => FakeAdapter; tavus: () => FakeAdapter };
let serverGrant: SessionGrant;
let posts: Array<{ url: string; body: Record<string, unknown> }>;
let client: PersonaClient;
beforeEach(() => {
  serverGrant = grant;
  posts = [];
  adapters = { anam: () => new FakeAdapter(), tavus: () => new FakeAdapter() };
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => ({
        getTracks: () => [],
        getAudioTracks: () => [{ stop: () => undefined }],
        getVideoTracks: () => [],
        clone() {
          return this;
        },
      })),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      unknown
    >;
    posts.push({ url, body });
    const json = url.endsWith('/sessions')
      ? serverGrant
      : url.endsWith('/failover')
        ? tavusGrant
        : answer(url, init);
    return { ok: true, status: 200, json: async () => json };
  });
  client = new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => adapters.anam(), tavus: () => adapters.tavus() },
  });
});
afterEach(() => cleanup());

function mount(props: Partial<React.ComponentProps<typeof PersonaRoom>> = {}) {
  return render(
    <PersonaProvider client={client}>
      <PersonaRoom persona="demo" initialInputMode="push_to_talk" {...props} />
    </PersonaProvider>,
  );
}

it('R6: disables Talk while the avatar greets and says why', async () => {
  serverGrant = { ...grant, client_config: { ...grant.client_config, greeting: true } };
  const adapter = new FakeAdapter({ greetsBeforeListening: true });
  adapters.anam = () => adapter;
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  const talk = await screen.findByRole('button', { name: 'Hold to talk' });
  expect(talk).toBeDisabled();
  expect(talk).toHaveAccessibleDescription('Wait for the greeting to finish…');
  fireEvent.keyDown(window, { code: 'Space' });
  expect(talk).toHaveAttribute('aria-pressed', 'false');
  act(() => {
    adapter.emit('speaking', { role: 'assistant', speaking: false });
  });
  await waitFor(() => expect(talk).toBeEnabled());
  expect(talk).not.toHaveAccessibleDescription();
});

it('R11: app callbacks see the initial failover and the provider actually selected', async () => {
  adapters.anam = () => new FakeAdapter({ start: 'failure' });
  const failovers: string[] = [];
  const states: string[] = [];
  mount({
    onFailover: (event) => failovers.push(`${event.from}->${event.to}:${event.reason}`),
    onStateChange: (state) => states.push(state),
  });
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Hold to talk' });
  expect(failovers).toEqual(['anam->tavus:start_failure']);
  expect(screen.getByText('Tavus')).toBeInTheDocument();
  // Each state change is reported once, even though the room also syncs after connecting.
  expect(states.filter((state) => state === 'live')).toHaveLength(1);
});

it('R11: early session events reach usePersonaSession subscribers', async () => {
  const adapter = new FakeAdapter();
  const start = adapter.start.bind(adapter);
  vi.spyOn(adapter, 'start').mockImplementation((credentials, context) => {
    adapter.emit('transcript', {
      id: 'greet',
      role: 'assistant',
      text: 'Welcome',
      final: true,
      interrupted: false,
      provider: 'anam',
    });
    return start(credentials, context);
  });
  adapters.anam = () => adapter;
  const seen: string[] = [];
  function Probe() {
    const { onTranscript, connect } = usePersonaSession();
    return (
      <button
        type="button"
        onClick={() => {
          onTranscript((turn) => seen.push(turn.text));
          void connect('demo');
        }}
      >
        Go
      </button>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Probe />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Go' }));
  await waitFor(() => expect(seen).toEqual(['Welcome']));
});

it('R18: the failover overlay names the next provider from the grant', async () => {
  let release: () => void = () => undefined;
  adapters.tavus = () => {
    const next = new FakeAdapter({ start: 'stall' });
    release = () => {
      void next.stop();
    };
    return next;
  };
  const adapter = new FakeAdapter();
  adapters.anam = () => adapter;
  mount();
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('button', { name: 'Hold to talk' });
  act(() => {
    adapter.emit('failure', {
      provider: 'anam',
      kind: 'CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION',
    });
  });
  expect(await screen.findByText(/Switching to Tavus/)).toBeInTheDocument();
  release();
});

it('R22: Escape cancels a hold and nothing is committed', async () => {
  const adapter = new FakeAdapter();
  adapters.anam = () => adapter;
  const turns: TurnEvent[] = [];
  function Turns() {
    const { session } = usePersonaSession();
    if (session && turns.length === 0) session.on('turn', (event) => turns.push(event));
    return null;
  }
  render(
    <PersonaProvider client={client}>
      <PersonaRoom persona="demo" initialInputMode="push_to_talk" />
      <Turns />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  const talk = await screen.findByRole('button', { name: 'Hold to talk' });
  fireEvent.keyDown(window, { code: 'Space' });
  expect(talk).toHaveAttribute('aria-pressed', 'true');
  act(() => {
    adapter.emit('transcript', {
      id: 'u1',
      role: 'user',
      text: 'scratch that',
      final: true,
      interrupted: false,
      provider: 'anam',
    });
  });
  fireEvent.keyDown(window, { code: 'Escape' });
  expect(talk).toHaveAttribute('aria-pressed', 'false');
  fireEvent.keyUp(window, { code: 'Space' });
  await waitFor(() => expect(turns[turns.length - 1]?.state).toBe('discarded'));
  expect(posts.filter((post) => post.body.action === 'commit')).toEqual([]);
  // Escape without a hold does nothing.
  fireEvent.keyDown(window, { code: 'Escape' });
  expect(talk).toHaveAttribute('aria-pressed', 'false');
});
