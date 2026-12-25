/** Counterpart of `test_ship_readiness.py` and of the server parts of `test_cost_safety.py`. */
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AnthropicBrain,
  AzureOpenAIBrain,
  GoogleBrain,
  InMemoryStore,
  type Session,
} from '../src/index';
import { newSession } from '../src/models';
import {
  ANAM_ID,
  build,
  CALLBACK_SECRET,
  coach,
  errorOf,
  Gate,
  never,
  pause,
  sayOk,
  send,
  settle,
  until,
  type Answer,
  type Data,
  type Harness,
} from './kit';

const TAVUS: { order: ('anam' | 'tavus')[] } = { order: ['tavus'] };
const start = (h: Harness, headers: Record<string, string> = {}): Promise<Answer> =>
  h.send('POST', '/sessions', { json: { persona: 'coach' }, headers });

describe('a server that was not started', () => {
  it('starts no call and says so once in the logs', async () => {
    const h = await build({ isStarted: false });
    for (let i = 0; i < 2; i += 1) {
      const refused = await start(h);
      expect([refused.status, refused.body.error]).toEqual([503, 'server_not_started']);
      expect(refused.body.message).toContain('server.start()');
    }
    expect(h.anam.startedPersonas).toEqual([]);
    expect(h.logs.all('server.not_started')).toMatchObject([{ level: 'error' }]);
  });

  it('can be started twice at a time, and never after it was stopped', async () => {
    const h = await build({ isStarted: false });
    await Promise.all([h.server.start(), h.server.start()]);
    expect(h.anam.listings).toBe(1);
    await h.server.stop();
    await h.server.stop();
    await expect(h.server.start()).rejects.toThrow(/Create a new PersonaServer/);
    expect((await start(h)).status).toBe(503);
  });

  it('can try again after a model could not be loaded', async () => {
    const ready = vi.fn().mockRejectedValueOnce(new Error('not installed'));
    const model = { name: 'm', stream: sayOk as never, ready };
    const h = await build({ isStarted: false, brains: { m: model } });
    await expect(h.server.start()).rejects.toThrow('not installed');
    await h.server.start();
    expect((await start(h)).status).toBe(200);
    await h.server.stop();
  });
});

describe('sizes', () => {
  it.each([
    [8192, 200],
    [8193, 422],
  ])('of metadata are counted in bytes: %i', async (size, status) => {
    // The JSON object adds eight bytes around the value.
    const x = 'é'.repeat((size - 8) >> 1) + 'x'.repeat(size % 2);
    const h = await build(TAVUS);
    const answer = await h.post('/sessions', { persona: 'coach', metadata: { x } });
    expect(answer.status).toBe(status);
  });

  it.each([
    [50, 4000, 200],
    [51, 1, 422],
    [1, 4001, 422],
  ])('of a transcript: %i turns of %i', async (count, length, status) => {
    const call = await (await build(TAVUS)).call();
    const turn = { role: 'user', provider: 'tavus', text: 'x'.repeat(length) };
    const answer = await call.post('transcript', { turns: Array(count).fill(turn) });
    expect(answer.status).toBe(status);
  });

  it('of a history: the newest 500 turns', async () => {
    const call = await (await build(TAVUS)).call();
    for (let first = 0; first < 501; first += 50) {
      const turns = Array.from({ length: Math.min(50, 501 - first) }, (_, i) => ({
        role: 'user',
        provider: 'tavus',
        text: String(first + i),
      }));
      expect((await call.post('transcript', { turns })).status).toBe(200);
    }
    const history = (await call.get()).body.history as Data[];
    expect(history.map(({ text }) => text)).toEqual(
      Array.from({ length: 500 }, (_, i) => String(i + 1)),
    );
  });

  it.each([
    [256 * 1024, 200],
    [256 * 1024 + 1, 413],
  ])('of a webhook that comes in pieces: %i', async (size, status) => {
    const h = await build();
    const raw = Buffer.from(status === 200 ? '{}'.padEnd(size) : '?'.repeat(size));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(raw.subarray(0, 128 * 1024));
        controller.enqueue(raw.subarray(128 * 1024));
        controller.close();
      },
    });
    const signature = createHmac('sha256', CALLBACK_SECRET).update(raw).digest('hex');
    const response = await h.server.fetch(
      new Request('http://test/persona/webhooks/tavus', {
        method: 'POST',
        body,
        headers: { 'x-tavus-signature': signature },
        duplex: 'half',
      } as RequestInit),
    );
    expect(response.status).toBe(status);
  });
});

describe('limits', () => {
  it.each([
    'maxSwitchesPerSession',
    'maxSessionsPerUser',
    'maxConcurrentSessions',
    'heartbeatTimeoutSeconds',
    'preflightTimeoutSeconds',
    'brainKeepaliveSeconds',
    'brainFirstTokenTimeoutSeconds',
    'brainIdleTimeoutSeconds',
  ])('%s must be positive', async (option) => {
    for (const value of [0, -1, NaN, Infinity])
      await expect(build({ [option]: value })).rejects.toThrow(option);
  });

  it('allow three manual switches by default, and repeats of the last one', async () => {
    const h = await build({ maxConcurrentSessions: 8 });
    const call = await h.call();
    const swap = (from: string, target: string): Promise<Answer> =>
      call.failover(from, 'manual', { target });
    for (const [from, to] of [
      ['anam', 'tavus'],
      ['tavus', 'anam'],
      ['anam', 'tavus'],
      ['anam', 'tavus'],
    ] as const)
      expect((await swap(from, to)).status).toBe(200);
    const refused = await swap('tavus', 'anam');
    expect([refused.status, errorOf(refused)]).toEqual([429, 'switch_limit_reached']);
    expect(h.tavus.stopped).toEqual(['c1']);
  });

  it('never stop an automatic failover', async () => {
    const h = await build({ order: ['tavus', 'anam'], maxSwitchesPerSession: 1 });
    h.tavus.startErrors.push(new Error('unavailable'));
    const call = await h.call();
    expect((await call.failover('anam', 'manual', { target: 'tavus' })).status).toBe(200);
    expect((await call.failover('tavus')).status).toBe(200);
    expect(h.anam.startedPersonas).toHaveLength(2);
  });

  it('refuse the fourth call by default', async () => {
    const h = await build(TAVUS);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await start(h)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('per user hold while a call is still starting', async () => {
    class SlowStore extends InMemoryStore {
      override async create(session: Session): Promise<void> {
        await settle(2);
        await super.create(session);
      }
    }
    const h = await build({
      ...TAVUS,
      store: new SlowStore(),
      authorize: (request) => ({ user_id: request.headers.get('x-user') ?? 42 }),
      maxSessionsPerUser: 1,
      maxConcurrentSessions: 5,
    });
    h.tavus.startGate = new Gate();
    const asked = [start(h, { 'x-user': 'one' }), start(h, { 'x-user': 'one' })];
    const first = await Promise.race(asked);
    expect([first.status, first.body.error]).toEqual([429, 'user_session_limit']);
    h.tavus.startGate.open();
    const granted = (await Promise.all(asked)).find(({ status }) => status === 200);
    expect((await start(h, { 'x-user': 'two' })).status).toBe(200);
    // An id that is not text identifies nobody, so it is not limited.
    for (let i = 0; i < 2; i += 1) expect((await start(h)).status).toBe(200);
    const { session_id: id, client_token: token } = granted?.body ?? {};
    await h.post(`/sessions/${String(id)}/end`, undefined, String(token));
    expect((await start(h, { 'x-user': 'one' })).status).toBe(200);
  });

  it('per user are named first when both are reached', async () => {
    const h = await build({
      ...TAVUS,
      authorize: () => ({ user_id: 'one' }),
      maxSessionsPerUser: 1,
      maxConcurrentSessions: 1,
    });
    await h.call();
    expect((await start(h)).body.error).toBe('user_session_limit');
  });
});

it('gives your authorize callback ten seconds', async () => {
  const h = await build({ authorize: () => never });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const asked = start(h);
  await vi.waitFor(() => {
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });
  await vi.advanceTimersByTimeAsync(9999);
  expect(h.logs.has('authorize.failed')).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  vi.useRealTimers();
  const answer = await asked;
  expect([answer.status, answer.body.error]).toEqual([503, 'authorize_timeout']);
  expect(h.anam.startedPersonas).toEqual([]);
});

it('refuses a brain secret that is not ASCII', async () => {
  const h = await build();
  const headers = { authorization: 'Bearer \xe9' };
  expect((await h.send('POST', '/brain/chat/completions', { json: {}, headers })).status).toBe(401);
});

describe('background work', () => {
  it('starts although the first sweep hangs', async () => {
    const h = await build({ isStarted: false, ...TAVUS });
    h.server.setTimings({ initialSweepMs: 10, sweepIntervalMs: 5 });
    vi.spyOn(h.anam, 'listActive').mockReturnValue(never);
    await h.server.start();
    expect(h.logs.first('sweeper.initial.failed').fields.error_class).toBe('TimeoutError');
    const call = await h.call();
    h.clock.advance(31);
    await until(() => h.tavus.stopped.length); // the watchdog runs
    await until(async () => (await call.session()).status === 'ended');
    h.server.setTimings({ shutdownMs: 50 });
    await h.server.stop();
  });

  it('goes on after a pass that fails, and ends with the server', async () => {
    const h = await build({ isStarted: false });
    h.server.setTimings({ sweepIntervalMs: 2 });
    const list = vi.spyOn(h.server.store, 'listActive').mockRejectedValue(new Error('down'));
    await h.server.start();
    await until(() => h.logs.all('cost_safety.pass.failed').length > 3);
    list.mockResolvedValue([]);
    await h.server.stop();
    const passes = list.mock.calls.length;
    await pause(15);
    expect(list).toHaveBeenCalledTimes(passes);
  });

  it('keeps no transcript request open when the server stops', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.owned.set(ANAM_ID, call.id);
    await call.register();
    const fetching = vi.spyOn(h.anam, 'fetchTranscript').mockReturnValue(never);
    await call.post('end');
    expect(fetching).toHaveBeenCalled();
    const begun = performance.now();
    await h.server.stop();
    expect(performance.now() - begun).toBeLessThan(2000);
  });
});

it('leaves your own clients of the models open, and closes your brains', async () => {
  const close = vi.fn();
  const brain = Object.assign(() => sayOk(), { close });
  const h = await build({ brain });
  await h.server.stop();
  expect(close).toHaveBeenCalledOnce();
  // The SDK's own clients keep nothing open: they use the `fetch` of Node.
  for (const model of [
    new AnthropicBrain({ apiKey: 'k' }),
    new GoogleBrain({ apiKey: 'k', model: 'm' }),
    new AzureOpenAIBrain({ apiKey: 'k', endpoint: 'https://h', deployment: 'd', apiVersion: 'v' }),
  ])
    await model.ready();
});

it('asks Anam whose call it is once, and again only after two seconds', async () => {
  const h = await build();
  const call = await h.call();
  const gate = new Gate();
  const lookup = vi.spyOn(h.anam, 'ownedAttempt').mockImplementation(async () => {
    await gate.opened;
    return null;
  });
  const asked = [call.register(), call.register()];
  await until(() => lookup.mock.calls.length);
  gate.open();
  expect((await Promise.all(asked)).map(({ status }) => status)).toEqual([403, 403]);
  const other = '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4';
  expect((await call.register(other)).status).toBe(503);
  h.clock.advance(2);
  expect((await call.register(other)).status).toBe(403);
  expect(lookup.mock.calls).toEqual([
    [ANAM_ID, call.id],
    [other, call.id],
  ]);
});

describe('calls this server does not know', () => {
  const orphan = (h: Harness, age: number, sessionId = `ps_${'9'.repeat(26)}`): void => {
    h.tavus.listing = [
      {
        providerSessionId: `c-${age}`,
        sessionId,
        attemptKey: null,
        createdAt: new Date(h.clock.now.getTime() - age * 1000),
      },
    ];
  };

  it('may be of another deployment, whatever the personas here are', async () => {
    const h = await build({ persona: { maxSessionSeconds: 30 } });
    h.server.removePersona('coach');
    for (const age of [100, 3599, 3700]) {
      orphan(h, age);
      await h.sweep();
    }
    expect(h.tavus.stopped).toEqual([]);
    orphan(h, 3800);
    await h.sweep();
    expect(h.tavus.stopped).toEqual(['c-3800']);
  });

  it('are not the calls it knows, however old', async () => {
    const h = await build(TAVUS);
    const session = newSession({
      id: `ps_${'8'.repeat(26)}`,
      persona: coach({ failover: TAVUS }),
      provider: 'tavus',
      createdAt: h.clock.now,
      lastHeartbeatAt: h.clock.now,
    });
    await h.server.store.create(session);
    orphan(h, 9999, session.id);
    await h.server.calls.sweeper.sweepProviders();
    expect(h.tavus.stopped).toEqual([]);
  });
});

it('answers a heartbeat of an unknown or ended call', async () => {
  const h = await build(TAVUS);
  const unknown = await send(h.server, 'POST', `/sessions/ps_${'f'.repeat(26)}/heartbeat`, {
    token: 'x',
  });
  expect(unknown.status).toBe(404);
  const call = await h.call();
  await call.post('end');
  expect((await call.beat()).status).toBe(410);
});
