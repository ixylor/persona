/** Counterpart of `test_session_control.py`: `listSessions` and `endSession`. */
import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type BrainContext, type PersonaServer } from '../src/index';
import { transcriptTurn } from '../src/models';
import {
  ANAM_ID,
  build,
  coach,
  DetachedStore,
  errorOf,
  Gate,
  never,
  settle,
  TestClock,
  until,
  type Call,
  type Harness,
} from './kit';

const STORES = [InMemoryStore, DetachedStore];
const BOTH: { order: ('anam' | 'tavus')[] } = { order: ['tavus', 'anam'] };
const TAVUS: { order: ('anam' | 'tavus')[] } = { order: ['tavus'] };
const UNKNOWN = `ps_${'f'.repeat(26)}`;

const withStore = (Store: typeof InMemoryStore, options = {}): Promise<Harness> => {
  const clock = new TestClock();
  return build({ ...TAVUS, store: new Store({ clock: clock.read }), ...options });
};
const endings = async (h: Harness): Promise<number> =>
  (await h.eventNames()).filter((name) => name === 'ended').length;
const locksOf = (h: Harness): number => h.server.calls.core.state.locks.size;

describe('listSessions', () => {
  it.each(STORES)('describes a running call (%o)', async (Store) => {
    const h = await withStore(Store, { authorize: () => ({ user_id: 'user-1' }) });
    expect(await h.server.listSessions()).toEqual([]);
    const call = await h.call();
    expect(await h.server.listSessions()).toEqual([
      {
        sessionId: call.id,
        userId: 'user-1',
        persona: 'coach',
        provider: 'tavus',
        status: 'active',
        startedAt: h.clock.now,
        deadlineAt: new Date(h.clock.now.getTime() + 900_000),
        stopPending: false,
      },
    ]);
    await h.server.endSession(call.id);
    expect(await h.server.listSessions()).toEqual([]);
  });

  it('shows nothing private', async () => {
    const h = await build({
      ...TAVUS,
      authorize: () => ({ user_id: 'user-1', claims: 'private-claim' }),
    });
    const call = await h.call({ metadata: { note: 'private-note' } });
    await call.ask('private-question');
    const session = await call.session();
    const text = JSON.stringify(await h.server.listSessions());
    for (const secret of [
      call.token,
      session.clientTokenHash ?? '',
      session.persona.prompt,
      session.attempts[0]?.key ?? '',
      'https://daily',
      'private-',
      'secret',
    ])
      expect(text).not.toContain(secret);
  });

  it.each([undefined, {}, { user_id: 7 }, { user_id: { email: 'private' } }])(
    'gives only a text as user id: %j',
    async (auth) => {
      const h = await build(auth ? { authorize: () => auth } : {});
      await h.call();
      expect((await h.server.listSessions()).map(({ userId }) => userId)).toEqual([null]);
    },
  );

  it.each(STORES)('shows an unconfirmed stop until it is confirmed (%o)', async (Store) => {
    const h = await withStore(Store);
    h.tavus.stopErrors.set('c1', new Error('offline'));
    const call = await h.call();
    expect(await h.server.endSession(call.id)).toBe('pending');
    expect(await h.server.listSessions()).toMatchObject([
      { sessionId: call.id, status: 'ended', stopPending: true },
    ]);
    h.tavus.stopErrors.clear();
    await h.sweep();
    expect(await h.server.listSessions()).toEqual([]);
  });

  it('shows a live call whose old provider is not stopped', async () => {
    const h = await build(BOTH);
    h.tavus.stopErrors.set('c1', new Error('offline'));
    await (await h.call()).failover('tavus');
    expect(await h.server.listSessions()).toMatchObject([
      { provider: 'anam', status: 'active', stopPending: true },
    ]);
  });
});

describe('endSession', () => {
  it.each(['browser', 'application'])('does the same for the %s', async (caller) => {
    const contexts: BrainContext[] = [];
    let isSpeaking = false;
    const h = await build({
      ...TAVUS,
      async *brain(ctx) {
        contexts.push(ctx);
        yield 'partial';
        isSpeaking = true;
        await never;
      },
    });
    const call = await h.call();
    const asked = call.ask('Hi');
    await until(() => isSpeaking);
    if (caller === 'browser')
      expect((await call.post('end')).body).toEqual({ ok: true, stop: 'confirmed' });
    else expect(await h.server.endSession(call.id)).toBe('confirmed');
    await asked;
    const beat = await call.beat();
    expect([beat.status, beat.body]).toEqual([410, { detail: { error: 'session_ended' } }]);
    expect(await h.eventNames()).toEqual(['started', 'ended']);
    expect(contexts[0]?.cancelled).toBe(true);
    expect(h.tavus.stopped).toEqual(['c1']);
    expect(await call.session()).toMatchObject({ status: 'ended', endReason: 'ended' });
    expect(await call.history()).toEqual([
      { role: 'user', text: 'Hi', interrupted: false },
      { role: 'assistant', text: 'partial', interrupted: true },
    ]);
  });

  it.each([
    ['left_the_shop', 'left_the_shop'],
    ['', 'ended'],
    ['x'.repeat(1000), 'x'.repeat(200)],
  ])('records the first reason, cut to 200 characters (%#)', async (reason, recorded) => {
    const h = await build(TAVUS);
    const call = await h.call();
    expect(await h.server.endSession(call.id, { reason })).toBe('confirmed');
    expect(await h.server.endSession(call.id, { reason: 'later' })).toBe('confirmed');
    expect((await call.session()).attempts[0]?.endReason).toBe(recorded);
  });

  it.each([UNKNOWN, '', 'not-a-session', `${UNKNOWN}\n`])('knows no call %j', async (id) => {
    const h = await build(TAVUS);
    await h.call();
    expect(await h.server.endSession(id)).toBeNull();
    expect([locksOf(h), h.tavus.stopped]).toEqual([0, []]);
  });

  it.each(STORES)(
    'tries an unconfirmed stop again and reports the end once (%o)',
    async (Store) => {
      const h = await withStore(Store);
      h.tavus.stopErrors.set('c1', new Error('offline'));
      const call = await h.call();
      expect(await h.server.endSession(call.id)).toBe('pending');
      expect(await h.server.endSession(call.id)).toBe('pending');
      h.tavus.stopErrors.clear();
      expect(await h.server.endSession(call.id)).toBe('confirmed');
      expect(await h.server.endSession(call.id)).toBe('confirmed');
      expect([await endings(h), h.tavus.stopped]).toEqual([1, ['c1']]);
    },
  );

  it('is pending until the browser reports the Anam call', async () => {
    const h = await build({ order: ['anam'] });
    const call = await h.call();
    expect(await h.server.endSession(call.id)).toBe('pending');
    h.anam.owned.set(ANAM_ID, call.id);
    expect((await call.register()).status).toBe(200);
    expect(h.anam.stopped).toEqual([ANAM_ID]);
    expect(await h.server.listSessions()).toEqual([]);
  });

  it('reports a failure of the store', async () => {
    const h = await build(TAVUS);
    const call = await h.call();
    vi.spyOn(h.server.store, 'get').mockRejectedValueOnce(new Error('database down'));
    await expect(h.server.endSession(call.id)).rejects.toThrow('database down');
    expect(await h.server.endSession(call.id)).toBe('confirmed');
  });
});

type Rival = 'application' | 'browser' | 'failover' | 'watchdog' | 'shutdown';

async function compete(kind: Rival, h: Harness, call: Call): Promise<void> {
  if (kind === 'browser') expect((await call.post('end')).status).toBe(200);
  else if (kind === 'failover') expect([200, 410]).toContain((await call.failover('tavus')).status);
  else if (kind === 'application') expect(await h.server.endSession(call.id)).toBe('confirmed');
  else if (kind === 'watchdog') await h.server.calls.sweeper.sweepSessions();
  else await h.server.stop();
}

describe('an end that meets something else', () => {
  const rivals: Rival[] = ['application', 'browser', 'failover', 'watchdog', 'shutdown'];
  const cases = rivals.flatMap((rival) =>
    [true, false].flatMap((isFirst) => STORES.map((Store) => [rival, isFirst, Store] as const)),
  );

  it.each(cases)(
    'stops everything and reports once: %s, end first %s, %o',
    async (rival, isFirst, Store) => {
      const h = await withStore(Store, BOTH);
      const call = await h.call();
      if (rival === 'watchdog') h.clock.advance(31); // the heartbeat is lost as well
      const gate = new Gate();
      h.tavus.stopGate = gate;
      const end = (): Promise<unknown> => h.server.endSession(call.id);
      const other = (): Promise<unknown> => compete(rival, h, call);
      // The first one holds the lock inside the provider's stop; the second one waits.
      const [first, second] = isFirst ? [end, other] : [other, end];
      const work = [first()];
      await until(() => locksOf(h) === 1);
      await settle(5);
      work.push(second());
      await settle(5);
      gate.open();
      await Promise.all(work);
      const session = await call.session();
      expect(session.status).toBe('ended');
      expect([h.tavus.stopped, await endings(h)]).toEqual([['c1'], 1]);
      // When the failover won, its new Anam attempt has no provider id yet and stays tracked.
      expect(session.attempts.map(({ stopState }) => stopState)).toEqual(
        rival === 'failover' && !isFirst ? ['confirmed', 'pending'] : ['confirmed'],
      );
      expect(locksOf(h)).toBe(0);
    },
  );

  it.each(STORES)('waits for a start and stops what it made (%o)', async (Store) => {
    const h = await withStore(Store);
    h.tavus.startGate = new Gate();
    const starting = h.call();
    await settle();
    const [listed] = await h.server.listSessions();
    expect(listed).toMatchObject({ status: 'starting' });
    const ending = h.server.endSession(listed?.sessionId ?? '');
    h.tavus.startGate.open();
    const call = await starting;
    expect(await ending).toBe('confirmed');
    expect(h.tavus.stopped).toEqual(['c1']);
    expect((await call.beat()).status).toBe(410);
  });

  it.each(STORES)('keeps turns that are added while the provider stops (%o)', async (Store) => {
    const h = await withStore(Store);
    const call = await h.call();
    const gate = new Gate();
    h.tavus.stopGate = gate;
    const ending = h.server.endSession(call.id);
    await settle();
    await h.server.store.appendTurn(
      call.id,
      transcriptTurn({ role: 'user', text: 'late', provider: 'tavus', source: 'client' }),
    );
    gate.open();
    expect(await ending).toBe('confirmed');
    expect((await call.history()).map(({ text }) => text)).toEqual(['late']);
  });

  it.each(STORES)('may be the brain itself (%o)', async (Store) => {
    let server: PersonaServer | undefined;
    const h = await withStore(Store, {
      async *brain(ctx: BrainContext) {
        yield 'Goodbye';
        await server?.endSession(ctx.sessionId, { reason: 'hang_up' });
      },
    });
    ({ server } = h);
    const call = await h.call();
    await call.ask('Hi');
    await until(() => h.tavus.stopped.length);
    expect(await h.server.endSession(call.id)).toBe('confirmed');
    expect((await call.session()).attempts[0]?.endReason).toBe('hang_up');
    expect((await call.history()).map(({ text }) => text)).toEqual(['Hi', 'Goodbye']);
    expect([h.tavus.stopped, await endings(h)]).toEqual([['c1'], 1]);
  });
});

it('can end the calls of one user only', async () => {
  const h = await build({ ...TAVUS, maxConcurrentSessions: 5 });
  const persona = coach({ failover: { order: ['tavus'] } });
  for (const userId of ['a', 'b', 'a']) await h.server.createSession(persona, { userId });
  const own = (await h.server.listSessions()).filter(({ userId }) => userId === 'a');
  await Promise.all(own.map(({ sessionId }) => h.server.endSession(sessionId)));
  expect((await h.server.listSessions()).map(({ userId }) => userId)).toEqual(['b']);
  expect(h.tavus.stopped).toEqual(['c1', 'c3']);
});

it('has no route of its own', async () => {
  const h = await build();
  for (const path of ['/sessions', `/sessions/${UNKNOWN}/kill`])
    expect(errorOf(await h.send('DELETE', path))).toBeUndefined();
});
