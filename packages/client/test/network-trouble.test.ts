// @vitest-environment jsdom
/** Drops, lost answers and sleep: the call waits, and only a provider that is down is replaced. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeAdapter, PersonaClient } from '../src';
import type {
  ClientAdapter,
  IdleEvent,
  NetworkEvent,
  PersonaError,
  PersonaSession,
  SessionGrant,
  TranscriptEvent,
} from '../src';
import { ConformanceStream, ConformanceTrack } from './conformance/adapter.conformance';
import { turnAnswer } from './turn-answer';

const grant: SessionGrant = {
  session_id: 'ps_idle',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  client_token: 'idle-token-fixture',
  credentials: { type: 'anam', session_token: 'short-lived' },
  client_config: {
    start_timeout_ms: 1000,
    media_stall_ms: 60000,
    input_mode: 'hands_free',
    camera_to_provider: false,
  },
};
const nextGrant: SessionGrant = {
  ...grant,
  provider: 'tavus',
  attempt: 2,
  remaining: [],
  credentials: {
    type: 'tavus',
    conversation_id: 'c1',
    room_url: 'https://tavus.daily.co/c1',
    meeting_token: 'short-lived',
  },
};
type Answer = { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>;
let session: PersonaSession;
let adapter: FakeAdapter;
let second: FakeAdapter;
let beats: number[];
let lastBeat: unknown;
let reports: unknown[];
let answerBeat: () => Answer;
let answerTurn: (init?: RequestInit) => Answer;
let answerSay: () => Answer;
let first: SessionGrant;
let answerFailover: (body: unknown) => Answer;
let idle: IdleEvent[];
let errors: string[];
let finals: TranscriptEvent[];
const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
  const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  let answer: Awaited<Answer> = {};
  if (url.endsWith('/heartbeat')) {
    lastBeat = body;
    beats.push((body as { quiet_seconds: number }).quiet_seconds);
    answer = await answerBeat();
  } else if (url.endsWith('/say')) {
    reports.push(body);
    answer = await answerSay();
  } else if (url.endsWith('/turn')) answer = await answerTurn(init);
  else if (url.endsWith('/failover')) answer = await answerFailover(body);
  else if (url.endsWith('/sessions')) answer = { body: first };
  else if (url.endsWith('/end')) answer = { body: { ok: true, stop: 'confirmed' } };
  const status = answer.status ?? 200;
  return {
    ok: status < 400,
    status,
    json: () => Promise.resolve(answer.body ?? { ok: true }),
  } as Response;
};
async function connect(custom?: ClientAdapter): Promise<void> {
  const client = new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => custom ?? adapter, tavus: () => second },
  });
  await client.prepareMicrophone();
  session = await client.connect({ persona: 'coach' });
  session.on('idle', (event) => idle.push(event));
  session.on('error', (error: PersonaError) => errors.push(error.code));
  session.on('transcript', (turn) => {
    if (turn.final) finals.push(turn);
  });
}
const wait = (seconds: number): Promise<unknown> => vi.advanceTimersByTimeAsync(seconds * 1000);
const avatar = (speaking: boolean, from = adapter): void => {
  from.emit('speaking', { role: 'assistant', speaking });
};
const user = (speaking: boolean): void => {
  adapter.emit('speaking', { role: 'user', speaking });
};
const heard = (text: string, more: Partial<TranscriptEvent> = {}): void => {
  adapter.emit('transcript', {
    id: `u:${text}`,
    role: 'user',
    text,
    final: true,
    interrupted: false,
    provider: 'anam',
    ...more,
  });
};
const says = (from = adapter): string[] => from.calls.filter((call) => call.startsWith('say:'));

beforeEach(() => {
  vi.useFakeTimers();
  answerFailover = () => ({ body: nextGrant });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: () => Promise.resolve(new ConformanceStream([new ConformanceTrack()])),
      enumerateDevices: () => Promise.resolve([]),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  adapter = new FakeAdapter();
  second = new FakeAdapter();
  first = grant;
  [beats, reports, idle, errors, finals] = [[], [], [], [], []];
  answerBeat = () => ({ body: { ok: true, rejoin: false } });
  answerTurn = (init) => ({ body: turnAnswer(init) });
  answerSay = () => ({});
});
afterEach(async () => {
  if (session.getState() !== 'ended') await session.end();
  await wait(5);
  vi.useRealTimers();
});

const online = vi.spyOn(navigator, 'onLine', 'get');
beforeEach(() => online.mockReturnValue(true));
const refuse = (status: number, error: string): Answer => ({ status, body: { detail: { error } } });
const reasonOf = (body: unknown): string => (body as { reason: string }).reason;

it('a laptop that slept 40 s rejoins the same provider (server holds the call)', async () => {
  await connect();
  await wait(1);
  const reasons: string[] = [];
  answerBeat = () => ({ body: { ok: true, rejoin: true } });
  answerFailover = (body) => {
    reasons.push(reasonOf(body));
    if (reasonOf(body) !== 'network') return refuse(409, 'provider_mismatch'); // as server.py
    adapter = new FakeAdapter();
    answerBeat = () => ({ body: { ok: true, rejoin: false } });
    return { body: { ...grant, attempt: 2 } };
  };
  vi.setSystemTime(Date.now() + 40_000); // no timer ran while asleep
  adapter.emit('failure', { provider: 'anam', kind: 'daily_error', transport: false });
  await wait(5);
  expect({ state: session.getState(), reasons }).toEqual({ state: 'live', reasons: ['network'] });
});

it('a laptop that slept 20 s does not move to the second provider', async () => {
  await connect();
  await wait(1);
  answerFailover = () => ({ body: nextGrant });
  vi.setSystemTime(Date.now() + 20_000);
  adapter.emit('failure', { provider: 'anam', kind: 'daily_error', transport: false });
  await wait(5);
  expect(session.getActiveProvider()).toBe('anam');
});

it('server known unreachable, provider then closed by the watchdog: the call waits', async () => {
  await connect();
  const events: NetworkEvent[] = [];
  session.on('network', (event) => events.push(event));
  answerBeat = () => new Promise(() => undefined); // requests hang
  answerFailover = () => Promise.reject(new Error('unreachable'));
  await wait(18);
  expect(events).toEqual([{ state: 'lost', side: 'server' }]);
  await wait(14); // the next heartbeat is on its way, the last failure is 14 s old
  adapter.emit('failure', {
    provider: 'anam',
    kind: 'CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION',
    transport: false,
  });
  await wait(4);
  expect(session.getState()).toBe('failing_over');
});

it('lost rejoin answer, then the watchdog holds the new attempt: the call survives', async () => {
  await connect();
  let calls = 0;
  answerFailover = () => {
    calls++;
    if (calls === 1) return Promise.reject(new Error('answer lost'));
    // The server knows the repeated request and starts anew, see test_network_trouble.py.
    answerBeat = () => ({ body: { ok: true, rejoin: false } });
    adapter = new FakeAdapter();
    return { body: { ...grant, attempt: 3 } };
  };
  answerBeat = () => ({ body: { ok: true, rejoin: true } });
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(20);
  expect([session.getState(), session.getActiveProvider(), calls]).toEqual(['live', 'anam', 2]);
});

it('offline while connecting: the call waits', async () => {
  adapter = new FakeAdapter({ start: 'stall' });
  answerFailover = () => Promise.reject(new Error('offline'));
  const client = new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => adapter, tavus: () => second },
  });
  await client.prepareMicrophone();
  let result = 'waiting';
  void client.connect({ persona: 'coach' }).then(
    (value) => {
      session = value;
      result = value.getState();
    },
    (cause: unknown) => (result = (cause as PersonaError).code),
  );
  await wait(0.2);
  online.mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  await wait(2);
  expect(result).not.toMatch(/error/);
});

it('a short drop during a rejoin does not move the call to the second provider', async () => {
  await connect();
  const stalled = new FakeAdapter({ start: 'stall' });
  const reasons: string[] = [];
  answerFailover = (body) => {
    reasons.push(reasonOf(body));
    if (reasons.length > 1) return { body: { ...nextGrant, attempt: 3 } };
    adapter = stalled;
    return { body: { ...grant, attempt: 2 } };
  };
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(0.2);
  online.mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  await wait(0.5);
  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  stalled.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(4);
  expect(reasons).not.toContain('provider_down');
});

it('a turn released while requests hang is kept, not failed', async () => {
  first = { ...grant, client_config: { ...grant.client_config, input_mode: 'push_to_talk' } };
  await connect();
  await wait(0);
  const turns: string[] = [];
  session.on('turn', (event) => turns.push(event.state));
  session.pushToTalk(true);
  heard('Still here');
  answerTurn = () => new Promise(() => undefined);
  answerBeat = () => new Promise(() => undefined);
  session.pushToTalk(false);
  for (let i = 0; i < 10; i++) await wait(1);
  expect(turns).toContain('settling');
  expect(turns).not.toContain('failed');
});

it('"still there?" is dropped when the person is back', async () => {
  await connect();
  await wait(1);
  user(true);
  answerBeat = () => ({
    body: {
      ok: true,
      rejoin: false,
      idle: { ends_in_seconds: 60 },
      say: [{ id: 'a1', text: 'Still there?' }],
    },
  });
  await wait(10); // the line arrives while the user is speaking
  answerBeat = () => ({ body: { ok: true, rejoin: false } }); // the server dropped it
  heard('Yes, I am back');
  user(false);
  await wait(0);
  avatar(true);
  avatar(false);
  await wait(1);
  expect(says()).toEqual([]);
});

it('a short offline moment in a background tab leaves a healthy call alone', async () => {
  await connect();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const failover = vi.fn(() => ({ body: { ...grant, attempt: 2 } }));
  answerFailover = failover;
  online.mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  await wait(1);
  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  avatar(true); // the provider still talks; a hidden page presents no frames
  await wait(6);
  hidden.mockRestore();
  expect(failover).not.toHaveBeenCalled();
});

it('a manual switch during the stall check is not restarted afterwards', async () => {
  await connect();
  const seen: string[] = [];
  let probe: (a: { body: unknown }) => void = () => undefined;
  answerBeat = () => new Promise((resolve) => (probe = resolve));
  answerFailover = async (body) => {
    seen.push(`${reasonOf(body)}:${(body as { from_provider: string }).from_provider}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (reasonOf(body) === 'network') second = new FakeAdapter();
    return { body: { ...nextGrant, attempt: seen.length + 1 } };
  };
  adapter.emit('failure', { provider: 'anam', kind: 'media_stall' });
  const switched = session.switchProvider();
  await wait(0.5);
  answerBeat = () => ({ body: { ok: true, rejoin: false } });
  probe({ body: { ok: true, rejoin: false } });
  await wait(5);
  await switched;
  expect(seen).toEqual(['manual:anam']);
});

it('a failover request lost on the way is asked again, not fatal', async () => {
  await connect();
  let calls = 0;
  answerFailover = () => (++calls === 1 ? Promise.reject(new Error('lost')) : { body: nextGrant });
  adapter.emit('failure', { provider: 'anam', kind: 'replica_left' });
  await wait(5);
  expect(session.getState()).not.toMatch(/error|ended/);
});

it('a rejoin answered with 503 by a restarting proxy waits', async () => {
  await connect();
  let calls = 0;
  answerFailover = () => (++calls === 1 ? { status: 503 } : { body: { ...grant, attempt: 2 } });
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(5);
  expect(session.getState()).not.toMatch(/error|ended/);
});

const endMicrophones = (): void => {
  for (const track of ConformanceTrack.all) track.stop();
};

it('opens the microphone again when a sleep ended it, before it rejoins', async () => {
  await connect();
  await wait(1);
  const replacement = new FakeAdapter();
  answerBeat = () => ({ body: { ok: true, rejoin: true } });
  answerFailover = () => {
    answerBeat = () => ({ body: { ok: true, rejoin: false } });
    adapter = replacement;
    return { body: { ...grant, attempt: 2 } };
  };
  endMicrophones();
  vi.setSystemTime(Date.now() + 40_000);
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(5);
  expect([session.getState(), errors]).toEqual(['live', []]);
  expect(replacement.contexts[0]?.micStream.getAudioTracks()[0]?.readyState).toBe('live');
});

it('replaces a microphone that is lost during the call, and says so when it cannot', async () => {
  await connect();
  await wait(1);
  const open = vi.spyOn(navigator.mediaDevices, 'getUserMedia');
  open.mockRejectedValue(new DOMException('gone', 'NotFoundError'));
  endMicrophones();
  await wait(31);
  expect(errors).toEqual(['microphone_lost']); // once, however often it is tried
  expect(session.getState()).toBe('live');
  open.mockImplementation(() =>
    Promise.resolve(
      new ConformanceStream([new ConformanceTrack('audio', 'headset')]) as unknown as MediaStream,
    ),
  );
  await wait(11);
  expect(adapter.calls).toContain('mic:headset');
});

it.each([false, true])(
  'rejoins when the provider connection closed, page hidden: %s',
  async (hide) => {
    await connect();
    await wait(1);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(hide);
    const failover = vi.fn(() => {
      adapter = new FakeAdapter();
      return { body: { ...grant, attempt: 2 } };
    });
    answerFailover = failover;
    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    await wait(5);
    adapter.emit('failure', {
      provider: 'anam',
      kind: 'CONNECTION_CLOSED_CODE_WEBRTC_FAILURE',
      transport: true,
    });
    await wait(1);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await wait(20);
    const result = [session.getState(), failover.mock.calls.length];
    hidden.mockRestore();
    expect(result).toEqual(['live', 1]);
  },
);

it('a microphone request that never settles does not block the rejoin and end()', async () => {
  await connect();
  await wait(1);
  let release: (s: MediaStream) => void = () => undefined;
  vi.spyOn(navigator.mediaDevices, 'getUserMedia').mockImplementation(
    () => new Promise((resolve) => (release = resolve)),
  );
  const replacement = new FakeAdapter();
  answerFailover = () => {
    adapter = replacement;
    return { body: { ...grant, attempt: 2 } };
  };
  for (const track of ConformanceTrack.all) track.stop();
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(120); // start_timeout_ms is 1000
  const state = session.getState();
  let ended = false;
  void session.end().then(() => (ended = true));
  await wait(60);
  const result = { state, ended, after: session.getState() };
  release(new ConformanceStream([new ConformanceTrack()]) as unknown as MediaStream);
  await wait(5);
  expect([result.state, result.ended]).toEqual(['error', true]);
});

it('after five rejoins the healthy second provider is tried', async () => {
  await connect();
  await wait(1);
  const reasons: string[] = [];
  answerFailover = (body) => {
    reasons.push(reasonOf(body));
    if (reasonOf(body) === 'network') return refuse(429, 'rejoin_limit_reached');
    return { body: nextGrant };
  };
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(10);
  expect([session.getState(), reasons]).toEqual(['live', ['network', 'provider_down']]);
});

it('a manual switch whose answer is lost does not end the call', async () => {
  await connect();
  await wait(1);
  let calls = 0;
  answerFailover = () => (++calls === 1 ? Promise.reject(new Error('lost')) : { body: nextGrant });
  const switched = session.switchProvider();
  await wait(10);
  await switched;
  expect([session.getState(), session.getActiveProvider(), calls]).toEqual(['live', 'tavus', 2]);
});

it('names the attempt it knows when a rejoin failed and the next provider is asked', async () => {
  await connect();
  await wait(1);
  const bodies: unknown[] = [];
  answerFailover = (body) => {
    bodies.push(body);
    if (reasonOf(body) === 'network') return refuse(502, 'providers_failed');
    return { body: { ...nextGrant, attempt: 3 } };
  };
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(10);
  expect(bodies[1]).toMatchObject({ reason: 'provider_down', expected_attempt: 1 });
  expect(session.getState()).not.toMatch(/error|ended/);
});

it('a call with blocked audio reports its attempt, so idle detection can end it', async () => {
  adapter = new FakeAdapter({ autoplayBlocked: true });
  await connect();
  await wait(35);
  expect(session.getState()).toBe('needs_user_gesture');
  expect(lastBeat).toMatchObject({ live_attempt: 1, blocked: true });
});

it('a lost failover answer and a longer drop do not end the call ', async () => {
  await connect();
  await wait(1);
  let calls = 0;
  answerFailover = () => {
    if (++calls > 1) {
      answerBeat = () => ({ body: { ok: true, rejoin: false } });
      return { body: { ...nextGrant, attempt: 3 } };
    }
    answerBeat = () => ({ body: { ok: true, rejoin: true } });
    return Promise.reject(new Error('answer lost'));
  };
  adapter.emit('failure', { provider: 'anam', kind: 'replica_left' });
  await wait(10);
  expect([calls, session.getState()]).toEqual([2, 'live']);
});

it.each([false, true])(
  'rejoins when a late frame came before the provider connection closed, page hidden: %s',
  async (hide) => {
    await connect();
    await wait(1);
    const events: string[] = [];
    session.on('network', (event) => events.push(event.state));
    const failover = vi.fn(() => {
      adapter = new FakeAdapter();
      return { body: { ...grant, attempt: 2 } };
    });
    answerFailover = failover;
    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    await wait(0.3);
    adapter.emit('videoFrame', undefined); // the jitter buffer runs out
    await wait(5);
    adapter.emit('failure', {
      provider: 'anam',
      kind: 'CONNECTION_CLOSED_CODE_WEBRTC_FAILURE',
      transport: true,
    });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(hide);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await wait(hide ? 600 : 20);
    const result = [session.getState(), failover.mock.calls.length, events];
    hidden.mockRestore();
    expect(result).toEqual(['live', 1, ['lost', 'rejoining', 'back']]);
  },
);

it('a lost failover answer is repeated within 3 s', async () => {
  await connect();
  await wait(1);
  const at: number[] = [];
  answerFailover = () => {
    at.push(Date.now());
    return at.length === 1 ? Promise.reject(new Error('lost')) : { body: nextGrant };
  };
  adapter.emit('failure', { provider: 'anam', kind: 'replica_left' });
  await wait(12);
  expect((at[1] ?? Infinity) - (at[0] ?? 0)).toBeLessThanOrEqual(3000);
});

it('leaves a connection alone that plays again after the provider reported it lost', async () => {
  await connect();
  await wait(1);
  const failover = vi.fn(() => ({ body: { ...grant, attempt: 2 } }));
  answerFailover = failover;
  online.mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  await wait(1);
  adapter.emit('failure', { provider: 'anam', kind: 'disconnect', transport: true });
  await wait(1);
  adapter.emit('videoFrame', undefined);
  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  await wait(3);
  expect([session.getState(), failover.mock.calls.length]).toEqual(['live', 0]);
});

it.each([0, 1])(
  'rejoins a hidden page whose connection closed while the server was away, clock step %s ms',
  async (tick) => {
    await connect();
    await wait(1);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const failover = vi.fn(() => {
      adapter = new FakeAdapter();
      return { body: { ...grant, attempt: 2 } };
    });
    answerFailover = failover;
    answerBeat = () => Promise.reject(new Error('unreachable'));
    await wait(11);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      vi.setSystemTime(Date.now() + tick);
    });
    adapter.emit('failure', {
      provider: 'anam',
      kind: 'CONNECTION_CLOSED_CODE_WEBRTC_FAILURE',
      transport: true,
    });
    await wait(3);
    answerBeat = () => ({ body: { ok: true, rejoin: false } });
    await wait(300);
    warn.mockRestore();
    hidden.mockRestore();
    expect([session.getState(), failover.mock.calls.length]).toEqual(['live', 1]);
  },
);
