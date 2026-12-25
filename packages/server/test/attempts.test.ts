/** Counterpart of `test_review2.py`: attempts, their keys, and starts that nobody can confirm. */
import { describe, expect, it, vi } from 'vitest';
import { PersonaServer, type OwnedCall } from '../src/index';
import { findMarker, placeholder } from '../src/marker';
import { newSession } from '../src/models';
import { AmbiguousStartError } from '../src/providers/base';
import {
  ANAM_ID as ID_A,
  build,
  coach,
  errorOf,
  Gate,
  Logs,
  recordingBrain,
  settle,
  spoken,
  until,
  type Answer,
  type Call,
  type Harness,
} from './kit';

const ID_B = '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4';
const TAVUS: { order: ('anam' | 'tavus')[] } = { order: ['tavus'] };

const keysOf = async (call: Call): Promise<string[]> =>
  (await call.session()).attempts.map(({ key }) => key);
const listed = (id: string, call: { id: string }, attemptKey: string | null): OwnedCall => ({
  providerSessionId: id,
  sessionId: call.id,
  attemptKey,
  createdAt: null,
});
/** Make Anam say that a call belongs to an attempt. */
function own(h: Harness, id: string, call: Call, key: string): void {
  h.anam.owned.set(id, call.id);
  h.anam.attemptOf.set(id, key);
}
/** Anam, then Tavus, then Anam again. */
async function switchedTwice(h: Harness): Promise<Call> {
  const call = await h.call();
  await call.failover('anam', 'manual', { target: 'tavus' });
  await call.failover('tavus', 'manual', { target: 'anam' });
  return call;
}

describe('the key of an attempt', () => {
  it('is different for each attempt and part of its marker', async () => {
    const call = await switchedTwice(await build());
    const keys = await keysOf(call);
    expect(new Set(keys).size).toBe(3);
    expect(findMarker(placeholder(call.id, keys[0]))).toEqual([call.id, keys[0]]);
  });

  it('keeps a late report of an old attempt away from the newer one', async () => {
    const h = await build();
    const call = await switchedTwice(h);
    const [first = '', , third = ''] = await keysOf(call);
    own(h, ID_A, call, first);
    own(h, ID_B, call, third);
    expect((await call.register(ID_B)).status).toBe(200);
    h.clock.advance(2);
    expect((await call.register(ID_A)).status).toBe(200);
    const { attempts } = await call.session();
    expect(attempts.map((attempt) => [attempt.providerSessionId, attempt.stopState])).toEqual([
      [ID_A, 'confirmed'],
      ['c1', 'confirmed'],
      [ID_B, 'none'],
    ]);
    expect(h.anam.stopped).toEqual([ID_A]);
  });

  it('that no attempt has makes a call a stray, which is stopped', async () => {
    const h = await build();
    const call = await h.call();
    own(h, ID_A, call, '0'.repeat(12));
    expect((await call.register()).status).toBe(200);
    expect(h.anam.stopped).toEqual([ID_A]);
    expect((await call.session()).attempts[0]?.providerSessionId).toBeNull();
    expect(await h.eventNames()).toContain('orphan_ended');
  });

  it('that is missing refuses the report', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.owned.set(ID_A, call.id);
    h.anam.latestKey.delete(call.id);
    expect((await call.register()).status).toBe(403);
    expect(h.anam.stopped).toEqual([]);
  });

  it('refuses a second call for an attempt that has one', async () => {
    const h = await build();
    const call = await switchedTwice(h);
    const [first = ''] = await keysOf(call);
    own(h, ID_A, call, first);
    own(h, ID_B, call, first);
    expect((await call.register(ID_A)).status).toBe(200);
    h.clock.advance(2);
    expect((await call.register(ID_B)).status).toBe(409);
    expect((await call.session()).attempts[0]?.providerSessionId).toBe(ID_A);
  });
});

describe('the budget', () => {
  it('counts calls that are not stopped, also of one session', async () => {
    const h = await build({ maxConcurrentSessions: 1 });
    const call = await h.call();
    // The Anam call was never reported, so its stop cannot be confirmed yet.
    const answer = await call.failover('anam', 'manual', { target: 'tavus' });
    expect([answer.status, errorOf(answer)]).toEqual([429, 'budget_exceeded']);
    expect(h.tavus.started).toEqual([]);
    expect((await call.session()).attempts).toHaveLength(1);
  });

  it('has room for a switch once the old call is stopped', async () => {
    const h = await build({ maxConcurrentSessions: 1 });
    const call = await h.call();
    h.anam.owned.set(ID_A, call.id);
    await call.register();
    expect((await call.failover('anam', 'manual')).status).toBe(200);
    expect([h.anam.stopped, h.tavus.started]).toEqual([[ID_A], ['c1']]);
  });

  it('is never exceeded by starts at the same moment', async () => {
    const h = await build({ ...TAVUS, maxConcurrentSessions: 2 });
    const start = (): Promise<Answer> => h.post('/sessions', { persona: 'coach' });
    const answers = await Promise.all([start(), start(), start(), start()]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 200, 429, 429]);
    expect(h.tavus.started).toHaveLength(2);
  });

  it('keeps nothing for a provider that refused', async () => {
    const h = await build({ maxConcurrentSessions: 1 });
    h.anam.startError = new Error('429 from provider');
    const call = await h.call();
    expect((await call.session()).attempts.map(({ provider }) => provider)).toEqual(['tavus']);
  });
});

describe('a provider listing', () => {
  it('finds and stops a call of an ended session that was never reported', async () => {
    const h = await build();
    const call = await h.call();
    await call.post('end');
    h.anam.listing = [listed(ID_A, call, (await keysOf(call))[0] ?? '')];
    await h.sweep();
    expect(h.anam.stopped).toEqual([ID_A]);
    const session = await call.session();
    expect(session.needsCleanup).toBe(false);
    expect(session.attempts[0]).toMatchObject({ providerSessionId: ID_A, stopState: 'confirmed' });
  });

  it('binds the live attempt, keeps it and stops the others', async () => {
    const h = await build();
    const call = await switchedTwice(h);
    const [first = '', , third = ''] = await keysOf(call);
    h.anam.listing = [
      listed(ID_A, call, first),
      listed(ID_B, call, third),
      listed('stray', call, 'f'.repeat(12)),
    ];
    await h.sweep();
    expect(h.anam.stopped.sort()).toEqual([ID_A, 'stray'].sort());
    expect((await call.session()).attempts[2]).toMatchObject({
      providerSessionId: ID_B,
      stopState: 'none',
    });
  });

  it('leaves a call without a key alone while its session runs', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.listing = [listed(ID_A, call, null)];
    await h.sweep();
    expect(h.anam.stopped).toEqual([]);
    await call.post('end');
    await h.sweep();
    expect(h.anam.stopped).toEqual([ID_A]);
  });

  it('is made at most every 30 seconds, and only while something is missing', async () => {
    const h = await build();
    const call = await h.call();
    const { sweeper } = h.server.calls;
    h.clock.advance(31);
    await sweeper.discover(); // nothing is missing
    expect(h.anam.listings).toBe(1);
    await call.post('end');
    await sweeper.discover();
    await sweeper.discover();
    expect(h.anam.listings).toBe(2);
    h.clock.advance(31);
    await sweeper.discover();
    expect(h.anam.listings).toBe(3);
  });

  it('is made every five minutes anyway', async () => {
    const h = await build();
    h.clock.advance(300);
    await h.server.calls.sweeper.discover();
    expect(h.anam.listings).toBe(2);
  });

  it('goes on when one call cannot be worked off', async () => {
    const h = await build();
    const [call, other] = [await h.call(), await h.call()];
    await other.post('end');
    h.anam.listing = [
      listed(ID_A, call, (await keysOf(call))[0] ?? ''),
      listed(ID_B, other, (await keysOf(other))[0] ?? ''),
    ];
    const update = h.server.store.update.bind(h.server.store);
    vi.spyOn(h.server.store, 'update').mockImplementation((session) =>
      session.id === call.id ? Promise.reject(new Error('store down')) : update(session),
    );
    await h.server.calls.sweeper.sweepProviders();
    expect(h.logs.has('sweeper.reconcile_failed')).toBe(true);
    expect(h.anam.stopped).toEqual([ID_B]);
    vi.restoreAllMocks();
  });
});

describe('a start whose browser is gone', () => {
  const abandoned = async (
    order: 'anam' | 'tavus',
    options = {},
  ): Promise<{ h: Harness; answer: Answer }> => {
    const h = await build({ order: [order], ...options });
    const gate = new Gate();
    h[order].startGate = gate;
    const gone = new AbortController();
    const asked = h.send('POST', '/sessions', { json: { persona: 'coach' }, signal: gone.signal });
    await until(() => h.logs.has('provider.start.requested'));
    gone.abort();
    const answer = await asked;
    h[order].startGate = null;
    gate.open();
    return { h, answer };
  };

  it('keeps no place for Anam: nobody got the token', async () => {
    const { h, answer } = await abandoned('anam', { maxConcurrentSessions: 1 });
    expect([answer.status, answer.body]).toEqual([499, { error: 'client_disconnected' }]);
    expect(h.logs.has('provider.start.cancelled')).toBe(true);
    expect(await h.server.listSessions()).toEqual([]);
    await h.call();
  });

  it('stays tracked for Tavus until the call is found and stopped', async () => {
    const { h } = await abandoned('tavus');
    const [session] = await h.server.store.listActive();
    expect(session).toMatchObject({
      status: 'ended',
      needsCleanup: true,
      attempts: [{ stopState: 'pending', endReason: 'start_cancelled' }],
    });
    if (session) h.tavus.listing = [listed('c9', session, session.attempts[0]?.key ?? '')];
    await h.sweep();
    expect(h.tavus.stopped).toEqual(['c9']);
    expect(await h.server.listSessions()).toEqual([]);
  });

  it('asks no provider when it was gone before', async () => {
    const h = await build(TAVUS);
    const signal = AbortSignal.abort();
    const starting = h.server.createSession(coach({ failover: TAVUS }), { signal });
    await expect(starting).rejects.toMatchObject({ name: 'CancelledError' });
    expect(h.tavus.started).toEqual([]);
    expect(await h.server.listSessions()).toEqual([]);
  });
});

describe('a start with an unknown outcome', () => {
  it('keeps its place until the call is found', async () => {
    const h = await build({ ...TAVUS, maxConcurrentSessions: 1 });
    h.tavus.startErrors.push(new AmbiguousStartError('timeout'));
    const failed = await h.post('/sessions', { persona: 'coach' });
    expect([failed.status, errorOf(failed)]).toEqual([502, 'providers_failed']);
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(429);
    const [session] = await h.server.store.listActive();
    if (session) h.tavus.listing = [listed('c-late', session, session.attempts[0]?.key ?? '')];
    await h.sweep();
    expect(h.tavus.stopped).toEqual(['c-late']);
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(200);
  });

  it('is given up when no call can exist any more', async () => {
    const h = await build(TAVUS);
    h.tavus.startErrors.push(new AmbiguousStartError('timeout'));
    await h.post('/sessions', { persona: 'coach' });
    const [session] = await h.server.store.listActive();
    h.clock.advance(120 + 900 + 60);
    await h.sweep();
    expect(session?.attempts[0]?.stopState).toBe('pending');
    h.clock.advance(1);
    await h.sweep();
    expect(session?.attempts[0]?.stopState).toBe('abandoned');
    expect(session?.needsCleanup).toBe(false);
  });

  it('prevents a second provider, which would cost twice', async () => {
    const h = await build({ order: ['tavus', 'anam'], maxConcurrentSessions: 1 });
    h.tavus.startErrors.push(new AmbiguousStartError('timeout'));
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(502);
    expect(h.anam.startedPersonas).toEqual([]);
    expect(await h.server.listSessions()).toMatchObject([{ status: 'ended', stopPending: true }]);
  });
});

describe('an attempt that was given up', () => {
  const givenUp = async (): Promise<{ h: Harness; call: Call }> => {
    const h = await build();
    const call = await h.call();
    await call.post('end');
    h.clock.advance(120 + 900 + 61);
    await h.sweep();
    expect((await call.session()).attempts[0]?.stopState).toBe('abandoned');
    return { h, call };
  };

  it('is stopped when the browser reports it after all', async () => {
    const { h, call } = await givenUp();
    h.anam.owned.set(ID_A, call.id);
    expect((await call.register()).status).toBe(200);
    expect(h.anam.stopped).toEqual([ID_A]);
    expect((await call.session()).attempts[0]?.stopState).toBe('confirmed');
  });

  it('is stopped when a listing shows it after all', async () => {
    const { h, call } = await givenUp();
    h.anam.listing = [listed(ID_A, call, (await keysOf(call))[0] ?? '')];
    await h.sweep();
    expect(h.anam.stopped).toEqual([ID_A]);
  });
});

it('ends a session that has been starting for too long', async () => {
  const h = await build();
  const session = newSession({
    id: `ps_${'a'.repeat(26)}`,
    persona: coach(),
    provider: 'tavus',
    status: 'starting',
    createdAt: h.clock.now,
  });
  await h.server.store.create(session);
  h.clock.advance(120);
  await h.sweep();
  expect(session.status).toBe('starting');
  h.clock.advance(1);
  await h.sweep();
  expect(session).toMatchObject({ status: 'ended', endReason: 'start_expired' });
});

it('warns when anybody could start paid calls', () => {
  const options = {
    brain: recordingBrain().brain,
    publicBaseUrl: 'https://host',
    brainSecret: 's',
    anamApiKey: 'key',
  };
  const [open, guarded] = [new Logs(), new Logs()];
  new PersonaServer({ ...options, logger: open });
  new PersonaServer({ ...options, logger: guarded, authorize: () => ({}) });
  expect(open.has('security.authorize_missing')).toBe(true);
  expect(guarded.has('security.authorize_missing')).toBe(false);
});

describe('the same words committed twice', () => {
  it('are two turns, and no commit is left over', async () => {
    const gate = new Gate();
    let asked = 0;
    const h = await build({
      persona: { input: { mode: 'push_to_talk' } },
      async *brain() {
        asked += 1;
        await gate.opened;
        yield 'ok';
      },
    });
    const call = await h.call();
    await call.commit('yes', 't1');
    const first = call.ask('yes');
    await until(() => asked === 1);
    await call.commit('yes', 't2');
    const second = call.ask('yes');
    await until(() => asked === 2);
    gate.open();
    expect((await Promise.all([first, second])).map(spoken)).toEqual(['', 'ok']);
    expect(asked).toBe(2);
    expect((await call.session()).pttCommits).toEqual([]);
    // The older reply was cut off before it said anything.
    expect((await call.history()).map(({ text }) => text)).toEqual(['yes', 'yes', 'ok']);
    await settle(2);
  });
});
