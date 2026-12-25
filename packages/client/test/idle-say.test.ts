// @vitest-environment jsdom
/** Idle detection and `say()` through a whole browser session. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
const spoke = (text: string, more: Partial<TranscriptEvent> = {}): void => {
  heard(text, { id: `a:${text}`, role: 'assistant', ...more });
};
const says = (from = adapter): string[] => from.calls.filter((call) => call.startsWith('say:'));
const lastBeat = (): number | undefined => beats[beats.length - 1];

it('waits while offline and rejoins the same provider when the server answers', async () => {
  const replacement = new FakeAdapter();
  const failover = vi.fn(() => {
    adapter = replacement;
    answerBeat = () => ({ body: { ok: true, rejoin: false } });
    return { body: { ...grant, attempt: 2 } };
  });
  answerFailover = failover;
  await connect();
  const events: NetworkEvent[] = [];
  session.on('network', (event) => events.push(event));
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  try {
    window.dispatchEvent(new Event('offline'));
    await wait(12);
    expect(failover).not.toHaveBeenCalled();
    const line = session.say('After the drop');
    online.mockReturnValue(true);
    answerBeat = () => ({ body: { ok: true, rejoin: true } });
    window.dispatchEvent(new Event('online'));
    await wait(0);
    expect(await line).toBe(true);
    expect(failover).toHaveBeenCalledWith({
      from_provider: 'anam',
      reason: 'network',
      target: 'anam',
      expected_attempt: 1,
    });
    expect(says(replacement)).toEqual(['say:After the drop']);
    expect(events).toEqual([
      { state: 'lost', side: 'user' },
      { state: 'rejoining', side: 'user' },
      { state: 'back', side: 'user' },
    ]);
  } finally {
    online.mockRestore();
  }
});

it('switches the provider after a drop when the server cannot rejoin (0.4.4)', async () => {
  const requests: unknown[] = [];
  answerFailover = (body) => {
    requests.push(body);
    return (body as { reason: string }).reason === 'network'
      ? { status: 409, body: { detail: { error: 'no_provider_left' } } }
      : { body: nextGrant };
  };
  answerBeat = () => ({ body: { ok: true } }); // no `rejoin`: the server does not know it
  await connect();
  adapter.emit('failure', { provider: 'anam', kind: 'CONNECTION_CLOSED_CODE_WEBRTC_FAILURE' });
  await wait(4);
  expect(session.getState()).toBe('live');
  expect(session.getActiveProvider()).toBe('tavus');
  expect(requests).toHaveLength(1);
});

it('keeps playing if only the server cannot be reached and emits warning once', async () => {
  await connect();
  const events: NetworkEvent[] = [];
  const ending: number[] = [];
  session.on('network', (event) => events.push(event));
  session.on('ending_soon', (event) => ending.push(event.ends_in_seconds));
  answerBeat = () => Promise.reject(new Error('offline'));
  await wait(10);
  expect(session.getState()).toBe('live');
  adapter.emit('videoFrame', undefined);
  answerBeat = () => ({ body: { ok: true, ending_soon: { ends_in_seconds: 45 } } });
  await wait(20);
  expect(ending).toEqual([45]);
  expect(events).toEqual([
    { state: 'lost', side: 'server' },
    { state: 'back', side: 'server' },
  ]);
});

it('keeps the existing media connection when frames return on their own', async () => {
  await connect();
  const failover = vi.fn(() => ({ body: nextGrant }));
  answerFailover = failover;
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  try {
    window.dispatchEvent(new Event('offline'));
    await wait(12);
    online.mockReturnValue(true);
    adapter.emit('videoFrame', undefined);
    window.dispatchEvent(new Event('online'));
    await wait(0);
    expect(session.getState()).toBe('live');
    expect(failover).not.toHaveBeenCalled();
    expect(lastBeat()).toBe(0);
  } finally {
    online.mockRestore();
  }
});

it('sends a hold released during the outage once on the replacement attempt', async () => {
  first = { ...grant, client_config: { ...grant.client_config, input_mode: 'push_to_talk' } };
  const replacement = new FakeAdapter();
  answerFailover = () => {
    adapter = replacement;
    answerBeat = () => ({ body: { ok: true, rejoin: false } });
    return { body: { ...first, attempt: 2 } };
  };
  await connect();
  expect(session.pushToTalk(true)).toBe(true);
  heard('Still here');
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  try {
    window.dispatchEvent(new Event('offline'));
    expect(session.pushToTalk(false)).toBe(true);
    await wait(12);
    expect(adapter.calls).not.toContain('user:Still here');
    online.mockReturnValue(true);
    answerBeat = () => ({ body: { ok: true, rejoin: true } });
    window.dispatchEvent(new Event('online'));
    await wait(1);
    expect(replacement.calls.filter((call) => call === 'user:Still here')).toHaveLength(1);
    expect(replacement.calls).toContain('mute:true');
  } finally {
    online.mockRestore();
  }
});

it('switches if the provider loses media again just after a successful rejoin', async () => {
  const replacement = new FakeAdapter();
  const reasons: string[] = [];
  answerFailover = (body) => {
    const { reason } = body as { reason: string };
    reasons.push(reason);
    if (reason === 'network') {
      adapter = replacement;
      return { body: { ...grant, attempt: 2 } };
    }
    return { body: { ...nextGrant, attempt: 3 } };
  };
  await connect();
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(0);
  expect(session.getActiveProvider()).toBe('anam');
  expect(replacement.calls).toContain('start');
  replacement.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(0);
  expect(session.getActiveProvider()).toBe('tavus');
  expect(reasons).toEqual(['network', 'provider_down']);
});

it('limits the heartbeat check to three seconds even if a heartbeat is already pending', async () => {
  await connect();
  const seen: NetworkEvent[] = [];
  session.on('network', (event) => seen.push(event));
  const failover = vi.fn(() => ({ body: nextGrant }));
  answerFailover = failover;
  answerBeat = () => new Promise(() => undefined);
  await wait(10);
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(3);
  expect(seen[seen.length - 1]).toEqual({ state: 'lost', side: 'user' });
  expect(session.getState()).toBe('failing_over');
  expect(failover).not.toHaveBeenCalled();
});

it('warns after two slow heartbeats and throttles real provider quality warnings', async () => {
  await connect();
  const seen: NetworkEvent[] = [];
  session.on('network', (event) => seen.push(event));
  answerBeat = () => new Promise((resolve) => setTimeout(() => resolve({}), 2500));
  await wait(12.5);
  expect(seen).toEqual([]);
  await wait(12.5);
  expect(seen).toEqual([{ state: 'weak', side: 'server' }]);
  adapter.emit('networkQuality', 'weak');
  expect(seen).toHaveLength(1);
  answerBeat = () => ({ body: { ok: true, rejoin: false } });
  await wait(10);
  adapter.emit('networkQuality', 'weak');
  adapter.emit('networkQuality', 'good');
  expect(seen).toEqual([
    { state: 'weak', side: 'server' },
    { state: 'back', side: 'server' },
    { state: 'weak', side: 'user' },
    { state: 'back', side: 'user' },
  ]);
});

it('gives media time to return when a heartbeat answers before the video', async () => {
  const replacement = new FakeAdapter();
  const failover = vi.fn(() => {
    adapter = replacement;
    return { body: { ...grant, attempt: 2 } };
  });
  answerFailover = failover;
  await connect();
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  try {
    window.dispatchEvent(new Event('offline'));
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await wait(1.9);
    expect(failover).not.toHaveBeenCalled();
    await wait(0.1);
    expect(failover).toHaveBeenCalledOnce();
    expect(replacement.calls).toContain('start');
  } finally {
    online.mockRestore();
  }
});

it('retries the same request when the rejoin grant response is lost', async () => {
  const replacement = new FakeAdapter();
  const failover = vi.fn<(body: unknown) => Answer>(() => {
    adapter = replacement;
    return { body: { ...grant, attempt: 2 } };
  });
  failover.mockRejectedValueOnce(new Error('Lost the response'));
  answerFailover = failover;
  await connect();
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(0);
  expect(session.getState()).toBe('failing_over');
  await wait(10);
  expect(replacement.calls).toContain('start');
  expect(failover.mock.calls).toHaveLength(2);
  expect(failover.mock.calls[0]).toEqual(failover.mock.calls[1]);
});

it('moves on when an adapter cannot start the same-provider rejoin', async () => {
  const replacement = new FakeAdapter({ start: 'failure' });
  const failover = vi.fn((body: unknown) => {
    if ((body as { reason: string }).reason === 'network') {
      adapter = replacement;
      return { body: { ...grant, attempt: 2 } };
    }
    return { body: { ...nextGrant, attempt: 3 } };
  });
  answerFailover = failover;
  await connect();
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(0);
  expect(replacement.calls).toContain('start');
  expect(second.calls).toContain('start');
  expect(failover.mock.calls[1]?.[0]).toMatchObject({ reason: 'provider_down' });
});

it('ends after a definite rejoin refusal when the call has no fallback', async () => {
  first = { ...grant, remaining: [] };
  const failover = vi.fn(() => ({ status: 502, body: { error: 'providers_failed' } }));
  answerFailover = failover;
  await connect();
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(0);
  expect(failover).toHaveBeenCalledOnce();
  expect(errors).toEqual(['no_provider_left']);
  expect(adapter.calls).toContain('stop');
});

it('keeps an unsent turn when the SDK server cannot take its commit', async () => {
  first = { ...grant, client_config: { ...grant.client_config, input_mode: 'push_to_talk' } };
  const seen: NetworkEvent[] = [];
  await connect();
  session.on('network', (event) => seen.push(event));
  answerTurn = (init) => {
    const { action } = JSON.parse(init?.body as string) as { action: string };
    if (action === 'commit') return Promise.reject(new Error('SDK server unreachable'));
    return { body: turnAnswer(init) };
  };
  const digest = vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new ArrayBuffer(32));
  try {
    expect(session.pushToTalk(true)).toBe(true);
    heard('Keep this turn');
    session.pushToTalk(false);
    await wait(1);
    expect(adapter.calls).not.toContain('user:Keep this turn');
    expect(seen).toEqual([{ state: 'lost', side: 'server' }]);
    answerTurn = (init) => ({ body: turnAnswer(init) });
    await wait(9);
    expect(adapter.calls.filter((call) => call === 'user:Keep this turn')).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    digest.mockRestore();
  }
});

it('reports accepted browser lines after the server returns without saying them again', async () => {
  await connect();
  answerSay = () => ({ status: 503 });
  expect(await session.say('Report this once')).toBe(true);
  await wait(6);
  expect(reports).toHaveLength(3);
  answerSay = () => ({});
  await wait(4);
  expect(reports).toHaveLength(4);
  expect(reports[3]).toEqual(reports[0]);
  expect(says()).toEqual(['say:Report this once']);
});

it('tries the current provider if a provider close follows a recent server outage', async () => {
  await connect();
  answerBeat = () => Promise.reject(new Error('SDK server unreachable'));
  await wait(10);
  answerBeat = () => ({ body: { ok: true, rejoin: false } });
  const replacement = new FakeAdapter();
  const failover = vi.fn((body: unknown) => {
    expect(body).toMatchObject({ reason: 'network', target: 'anam' });
    adapter = replacement;
    return { body: { ...grant, attempt: 2 } };
  });
  answerFailover = failover;
  adapter.emit('failure', {
    provider: 'anam',
    kind: 'CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION',
  });
  await wait(0);
  expect(failover).toHaveBeenCalledOnce();
  expect(replacement.calls).toContain('start');
  expect(second.calls).not.toContain('start');
});

it.each([grant, nextGrant])(
  'refuses a rejoin grant with the wrong provider or attempt',
  async (bad) => {
    answerFailover = () => ({ body: bad });
    await connect();
    adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
    await wait(0);
    expect(errors).toEqual(['provider_mismatch']);
    expect(adapter.calls.filter((call) => call === 'start')).toHaveLength(1);
    expect(second.calls).not.toContain('start');
  },
);

it('ends when the rejoin reports the call already ended', async () => {
  answerFailover = () => ({ status: 410, body: { error: 'session_ended' } });
  await connect();
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(0);
  expect(session.getState()).toBe('ended');
  expect(second.calls).not.toContain('start');
});

it('ends locally without waiting for a rejoin request to answer', async () => {
  const late = new FakeAdapter();
  let grantArrives: (answer: { body: SessionGrant }) => void = () => undefined;
  const failover = vi.fn(
    () =>
      new Promise<{ body: SessionGrant }>((resolve) => {
        grantArrives = resolve;
      }),
  );
  answerFailover = failover;
  await connect();
  adapter.emit('failure', { provider: 'anam', kind: 'transport_lost' });
  await wait(0);
  expect(failover).toHaveBeenCalledOnce();
  await session.end();
  adapter = late;
  grantArrives({ body: { ...grant, attempt: 2 } });
  await wait(0);
  expect(session.getState()).toBe('ended');
  expect(late.calls).not.toContain('start');
});

it('keeps autoplay blocked when the old media connection recovers on its own', async () => {
  adapter = new FakeAdapter({ autoplayBlocked: true });
  await connect();
  const failover = vi.fn(() => ({ body: nextGrant }));
  answerFailover = failover;
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  try {
    window.dispatchEvent(new Event('offline'));
    await wait(1);
    online.mockReturnValue(true);
    adapter.emit('videoFrame', undefined);
    window.dispatchEvent(new Event('online'));
    await wait(0);
    expect(session.getState()).toBe('needs_user_gesture');
    expect(failover).not.toHaveBeenCalled();
  } finally {
    online.mockRestore();
  }
});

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
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('idle detection in the browser', () => {
  const idleAnswer = (left: number | null): (() => Answer) => {
    return () => ({ body: { ok: true, idle: { ends_in_seconds: left }, next_seconds: 2 } });
  };

  it('tells the server with every heartbeat how long nobody has spoken', async () => {
    await connect();
    await wait(10);
    expect(lastBeat()).toBeCloseTo(10, 1);
    heard('Hello');
    await wait(10);
    expect(lastBeat()).toBeCloseTo(10, 1);
    expect(beats).toEqual([0, 10, 10]);
  });

  it('reports idle once, and asks sooner while it lasts', async () => {
    await connect();
    answerBeat = idleAnswer(120);
    await wait(10);
    expect(idle).toEqual([{ state: 'idle', ends_in_seconds: 120 }]);
    await wait(6);
    expect(beats).toHaveLength(5);
    expect(idle).toHaveLength(1);
  });

  it('tells the server at once when somebody speaks again, and reports the next silence', async () => {
    await connect();
    answerBeat = idleAnswer(120);
    await wait(10);
    answerBeat = () => ({ body: { ok: true, rejoin: false } });
    heard('I am here');
    await wait(0);
    expect(idle[1]).toEqual({ state: 'active', ends_in_seconds: null });
    expect(beats).toHaveLength(3);
    expect(lastBeat()).toBe(0);
    answerBeat = idleAnswer(null);
    await wait(10);
    expect(idle[2]).toEqual({ state: 'idle', ends_in_seconds: null });
  });

  it('ignores an idle answer that crossed with the voice of the user', async () => {
    await connect();
    let release: (answer: { body: unknown }) => void = () => undefined;
    answerBeat = () => new Promise((resolve) => (release = resolve));
    await wait(10);
    heard('Wait');
    answerBeat = () => ({ body: { ok: true, rejoin: false } });
    release({ body: { ok: true, idle: { ends_in_seconds: 5 } } });
    await wait(0);
    expect(idle).toEqual([]);
    expect(beats).toHaveLength(3);
    expect(lastBeat()).toBe(0);
  });

  it('says that the call ended because nobody spoke', async () => {
    await connect();
    answerBeat = () => ({
      status: 410,
      body: { detail: { error: 'session_ended', reason: 'idle_timeout' } },
    });
    await wait(10);
    expect(idle).toEqual([{ state: 'ended', ends_in_seconds: 0 }]);
    expect(session.getState()).toBe('ended');
  });

  it('does not call any other end idle', async () => {
    await connect();
    answerBeat = () => ({ status: 410, body: { detail: { error: 'session_ended' } } });
    await wait(10);
    expect(idle).toEqual([]);
    expect(session.getState()).toBe('ended');
  });

  it('holds the clock while the user speaks, also before there are words', async () => {
    await connect();
    await wait(4);
    user(true);
    await wait(26);
    expect(lastBeat()).toBeCloseTo(4, 1);
  });

  it('does not hear a user whose microphone is off', async () => {
    await connect();
    user(true);
    await session.setMicEnabled(false);
    await wait(10);
    expect(lastBeat()).toBeCloseTo(10, 1);
    user(false);
    user(true);
    await wait(10);
    expect(lastBeat()).toBeCloseTo(20, 1);
  });

  it('counts a push-to-talk hold as talking, although the server hears nothing', async () => {
    first = { ...grant, client_config: { ...grant.client_config, input_mode: 'push_to_talk' } };
    await connect();
    await wait(5);
    expect(session.pushToTalk(true)).toBe(true);
    await wait(25);
    expect(lastBeat()).toBe(0);
    session.pushToTalk(false);
    await wait(10);
    expect(lastBeat()).toBeCloseTo(10, 0);
  });

  it('starts the clock anew when push to talk begins while idle', async () => {
    first = { ...grant, client_config: { ...grant.client_config, input_mode: 'push_to_talk' } };
    await connect();
    answerBeat = idleAnswer(5);
    await wait(10);
    answerBeat = () => ({ body: { ok: true, rejoin: false } });
    session.pushToTalk(true);
    await wait(0);
    expect(idle.map((event) => event.state)).toEqual(['idle', 'active']);
    expect(lastBeat()).toBe(0);
    session.cancelTalk();
  });

  it('keeps counting silence across a failover, without the time it took', async () => {
    await connect();
    await wait(9);
    adapter.emit('failure', { provider: 'anam', kind: 'test' });
    await wait(1);
    expect(session.getActiveProvider()).toBe('tavus');
    expect(lastBeat()).toBeCloseTo(9, 0);
  });
});

describe('say()', () => {
  it('speaks the exact words, shows them once and tells the server', async () => {
    await connect();
    const done = session.say('  Are you\nstill there? ');
    await wait(0);
    expect(await done).toBe(true);
    expect(says()).toEqual(['say:Are you still there?']);
    expect(session.getTranscript()).toMatchObject([
      { role: 'assistant', text: 'Are you still there?', final: false },
    ]);
    // The provider reports its speech in its own way.
    spoke('Are you', { id: 'a:1', final: false });
    avatar(true);
    spoke('Are you still there', { id: 'a:1' });
    avatar(false);
    spoke('Are you still there?', { id: 'a:late' });
    expect(finals).toMatchObject([{ text: 'Are you still there?', interrupted: false }]);
    expect(session.getTranscript()).toHaveLength(1);
    expect(reports).toMatchObject([{ text: 'Are you still there?' }]);
  });

  it('does not take the next answer for its own words', async () => {
    await connect();
    void session.say('Hello!');
    await wait(0);
    avatar(true);
    avatar(false);
    heard('Hi');
    spoke('Hello! How are you?');
    expect(finals.map((turn) => turn.text)).toEqual(['Hello!', 'Hi', 'Hello! How are you?']);
  });

  it('shows what was heard when the user cuts the words off', async () => {
    await connect();
    void session.say('There are two minutes left.');
    await wait(0);
    avatar(true);
    spoke('There are two', { interrupted: true });
    avatar(false);
    expect(finals).toMatchObject([{ text: 'There are two', interrupted: true }]);
  });

  it('waits for the avatar, then keeps the order of the calls', async () => {
    await connect();
    avatar(true);
    void session.say('One.');
    void session.say('Two.');
    await wait(5);
    expect(says()).toEqual([]);
    avatar(false);
    await wait(0);
    expect(says()).toEqual(['say:One.']);
    avatar(true);
    avatar(false);
    await wait(0);
    expect(says()).toEqual(['say:One.', 'say:Two.']);
  });

  it('lets the user finish and the avatar answer first', async () => {
    await connect();
    user(true);
    void session.say('By the way.');
    heard('What is new?');
    user(false);
    await wait(2);
    expect(says()).toEqual([]);
    avatar(true);
    await wait(20);
    avatar(false);
    await wait(0);
    expect(says()).toHaveLength(1);
  });

  it('is not held up by speech whose end the provider never reports', async () => {
    await connect();
    user(true);
    heard('What is new?');
    void session.say('By the way.');
    avatar(true);
    avatar(false);
    await wait(0);
    expect(says()).toHaveLength(1);
  });

  it('does not wait for ever for an answer that never comes', async () => {
    await connect();
    heard('Hm');
    void session.say('By the way.');
    await wait(9);
    expect(says()).toEqual([]);
    await wait(1);
    expect(says()).toHaveLength(1);
  });

  it('goes on at once after a sound that was only noise', async () => {
    await connect();
    user(true);
    void session.say('By the way.');
    user(false);
    expect(says()).toEqual([]);
    adapter.emit('noise', undefined);
    await wait(0);
    expect(says()).toHaveLength(1);
  });

  it('waits while push to talk is held', async () => {
    first = { ...grant, client_config: { ...grant.client_config, input_mode: 'push_to_talk' } };
    await connect();
    await wait(0);
    session.pushToTalk(true);
    void session.say('By the way.');
    await wait(5);
    expect(says()).toEqual([]);
    session.pushToTalk(false);
    await wait(3); // nothing was heard, so nobody answers
    expect(says()).toHaveLength(1);
  });

  it('waits for a greeting that has not begun yet', async () => {
    first = { ...grant, client_config: { ...grant.client_config, greeting: true } };
    await connect();
    void session.say('Shall we start?');
    await wait(1);
    avatar(true);
    await wait(3);
    expect(says()).toEqual([]);
    avatar(false);
    await wait(0);
    expect(says()).toHaveLength(1);
  });

  it('is not activity: the clock only stops while the words are spoken', async () => {
    await connect();
    await wait(9);
    void session.say('Are you still there?');
    await wait(0);
    avatar(true);
    await wait(3);
    avatar(false);
    await wait(8);
    expect(lastBeat()).toBeCloseTo(17, 0);
  });

  it('says the words of the server once and reports them, also when a report was lost', async () => {
    await connect();
    const body = { ok: true, say: [{ id: 'abc1', text: 'Hello?' }], next_seconds: 2 };
    answerBeat = () => ({ body });
    answerSay = () => ({ status: 503 });
    await wait(10);
    expect(says()).toEqual(['say:Hello?']);
    expect(reports).toEqual([{ id: 'abc1' }]);
    avatar(true);
    avatar(false);
    answerSay = () => ({});
    await wait(2);
    expect(says()).toHaveLength(1);
    expect(reports[1]).toEqual({ id: 'abc1', ok: true });
    expect(finals).toHaveLength(1);
  });

  it('reports its own words again when the server could not be reached', async () => {
    await connect();
    answerSay = () => ({ status: 503 });
    void session.say('Hello?');
    await wait(0);
    answerSay = () => ({});
    await wait(1);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toEqual(reports[1]);
  });

  it('still speaks when the server is older than 0.4.5', async () => {
    await connect();
    answerSay = () => ({ status: 404 });
    expect(await session.say('Hello?')).toBe(true);
    await wait(10);
    expect(reports).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('speaks on the next provider when the first one is lost', async () => {
    await connect();
    let refuse: (cause: Error) => void = () => undefined;
    adapter.say = () =>
      new Promise<void>((_resolve, reject) => {
        refuse = reject;
      }) as unknown as undefined;
    const done = session.say('Hello?');
    await wait(0);
    adapter.emit('failure', { provider: 'anam', kind: 'test' });
    refuse(new Error('closed'));
    await wait(1);
    expect(says(second)).toEqual(['say:Hello?']);
    expect(await done).toBe(true);
    expect(errors).toEqual([]);
  });

  it('marks words as interrupted when their provider is lost', async () => {
    await connect();
    await session.say('Hello?');
    avatar(true);
    adapter.emit('failure', { provider: 'anam', kind: 'test' });
    await wait(1);
    expect(finals).toMatchObject([{ text: 'Hello?', interrupted: true, attempt: 1 }]);
    expect(says(second)).toEqual([]);
  });

  it('reports words the provider refuses, and goes on with the next ones', async () => {
    await connect();
    const say = adapter.say.bind(adapter);
    adapter.say = () => {
      adapter.say = say;
      throw new Error('no');
    };
    const refused = session.say('One.');
    const next = session.say('Two.');
    expect(await refused).toBe(false);
    expect(await next).toBe(true);
    expect(errors).toEqual(['say_failed']);
    expect(session.getState()).toBe('live');
    expect(finals).toEqual([]);
  });

  it('tells the server when its words could not be said', async () => {
    await connect();
    adapter.say = () => new Promise(() => undefined) as unknown as undefined;
    const body = { ok: true, say: [{ id: 'abc1', text: 'Hello?' }] };
    answerBeat = () => ({ body });
    await wait(18);
    expect(errors).toEqual(['say_timeout']);
    expect(reports).toEqual([{ id: 'abc1', ok: false }]);
  });

  it('needs an adapter that can do it', async () => {
    const old: ClientAdapter = adapter;
    Object.defineProperty(old, 'say', { value: undefined });
    await connect(old);
    expect(await session.say('Hello?')).toBe(false);
    expect(errors).toEqual(['say_unsupported']);
  });

  it('refuses empty and very long text', async () => {
    await connect();
    await expect(session.say(' \n ')).rejects.toMatchObject({ code: 'say_empty' });
    await expect(session.say('x'.repeat(1001))).rejects.toMatchObject({ code: 'say_too_long' });
  });

  it('resolves false when the call ends first', async () => {
    await connect();
    avatar(true);
    const waiting = session.say('Hello?');
    await session.end();
    expect(await waiting).toBe(false);
    expect(await session.say('Hello?')).toBe(false);
  });
});
