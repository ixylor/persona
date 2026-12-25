/** Counterpart of `test_network_events.py` and `test_network_trouble.py`. */
import { describe, expect, it } from 'vitest';
import { AmbiguousStartError } from '../src/providers/base';
import { addSeconds } from '../src/models';
import { build, type Answer, type Call, type Harness } from './kit';

const BEAT = { can_rejoin: true, live_attempt: 1 };
const REJOIN = { target: 'tavus', expected_attempt: 1 };
const BOTH: { order: ('anam' | 'tavus')[] } = { order: ['tavus', 'anam'] };

const rejoin = (call: Call, attempt = 1): Promise<Answer> =>
  call.failover('tavus', 'network', { ...REJOIN, expected_attempt: attempt });

/** A call whose browser is new, then away for longer than the server waits for heartbeats. */
async function lose(h: Harness): Promise<Call> {
  const call = await h.call();
  await call.beat(BEAT);
  h.clock.advance(31);
  await h.sweep();
  return call;
}

describe('a lost connection', () => {
  it('ends the call of an old browser as soon as its provider is stopped', async () => {
    const h = await build({ order: ['tavus'] });
    const call = await h.call();
    await call.post('heartbeat');
    h.clock.advance(31);
    await h.sweep();
    expect(h.tavus.stopped).toEqual(['c1']);
    expect((await call.post('heartbeat')).status).toBe(410);
    expect(await h.event('ended')).toMatchObject({
      reason: 'heartbeat_lost',
      providers: ['tavus'],
    });
  });

  it('stops the provider, keeps the place and waits for a new browser', async () => {
    const h = await build({ order: ['tavus'], maxConcurrentSessions: 1 });
    const call = await lose(h);
    expect(h.tavus.stopped).toEqual(['c1']);
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(429);
    expect(await h.eventNames()).toEqual(['started', 'live', 'network_lost']);
    expect((await h.event('live')).provider).toBe('tavus');
    expect((await h.event('network_lost')).endsInSeconds).toBe(60);
    h.clock.advance(61);
    await h.sweep();
    expect((await call.beat(BEAT)).status).toBe(410);
    expect(await h.event('ended')).toMatchObject({ reason: 'heartbeat_lost', seconds: 31 });
  });

  it('ends when a heartbeat comes after the waiting time', async () => {
    const h = await build(BOTH);
    const call = await lose(h);
    h.clock.advance(61);
    expect((await call.beat(BEAT)).status).toBe(410);
    const other = await lose(h);
    h.clock.advance(61);
    expect((await rejoin(other)).status).toBe(410);
  });

  it('rejoins within its own limit and repeats the same grant', async () => {
    const h = await build({ ...BOTH, maxSwitchesPerSession: 1 });
    const call = await lose(h);
    expect((await call.beat({ can_rejoin: true })).body.rejoin).toBe(true);
    const wrong = await call.failover('tavus', 'network', { target: 'anam', expected_attempt: 1 });
    expect(wrong.status).toBe(409);
    expect((await call.failover('tavus', 'network', { target: 'tavus' })).status).toBe(409);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const first = await rejoin(call, attempt);
      expect(first.status, first.text).toBe(200);
      expect(first.body).toMatchObject({ provider: 'tavus', max_session_seconds: 869 });
      expect((await rejoin(call, attempt)).body).toEqual(first.body);
    }
    expect((await rejoin(call, 6)).status).toBe(429);
    expect(h.anam.startedPersonas).toEqual([]);
    expect(h.tavus.stopped).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    expect((await call.session()).manualSwitches).toBe(0);
    await call.post('end');
    expect(h.tavus.stopped.at(-1)).toBe('c6');
    const names = await h.eventNames();
    const count = (name: string): number => names.filter((item) => item === name).length;
    expect([count('live'), count('network_back'), count('failover')]).toEqual([1, 1, 5]);
    expect(await h.event('failover')).toMatchObject({
      provider: 'tavus',
      fromProvider: 'tavus',
      reason: 'network',
    });
    expect((await h.event('ended')).seconds).toBe(31);
  });

  it('moves to the next provider when no rejoin is left', async () => {
    const h = await build(BOTH);
    const call = await h.call();
    let attempt = 0;
    let answer: Answer;
    do {
      attempt += 1;
      await call.beat({ can_rejoin: true, live_attempt: attempt });
      h.clock.advance(31);
      await h.sweep();
      answer = await rejoin(call, attempt);
    } while (answer.status === 200 && attempt < 8);
    expect([attempt, answer.status]).toEqual([6, 429]);
    const moved = await call.failover('tavus', 'provider_down', { expected_attempt: attempt });
    expect([moved.status, moved.body.provider]).toEqual([200, 'anam']);
  });

  it.each(['browser', 'server', 'deadline', 'disabled'])(
    'counts for the user and never delays the end (%s)',
    async (end) => {
      const h = await build({
        order: ['tavus'],
        persona: { maxSessionSeconds: 60 },
        maxSessionsPerUser: 1,
        reconnectSeconds: end === 'disabled' ? 0 : 60,
        authorize: () => ({ user_id: 'one-user' }),
      });
      const call = await lose(h);
      if (end !== 'disabled') {
        const limited = await h.post('/sessions', { persona: 'coach' });
        expect([limited.status, limited.body.error]).toEqual([429, 'user_session_limit']);
      }
      if (end === 'browser') expect((await call.post('end')).status).toBe(200);
      else if (end === 'server')
        expect(await h.server.endSession(call.id, { reason: 'admin' })).toBe('confirmed');
      else if (end === 'deadline') {
        h.clock.advance(29);
        await h.sweep();
      }
      expect((await call.beat(BEAT)).status).toBe(410);
      expect(h.tavus.stopped).toEqual(['c1']);
      if (end === 'disabled') expect(await h.eventNames()).not.toContain('network_lost');
      else expect((await h.event('network_lost')).endsInSeconds).toBe(29);
    },
  );
});

describe('the time limit', () => {
  it('is announced once to the application', async () => {
    const h = await build({
      order: ['tavus'],
      persona: { maxSessionSeconds: 60, endingSoonSeconds: 20 },
      heartbeatTimeoutSeconds: 100,
    });
    const call = await h.call();
    expect((await call.beat({ live_attempt: 1 })).body.next_seconds).toBe(10);
    h.clock.advance(35);
    expect((await call.beat({ live_attempt: 1 })).body.next_seconds).toBe(5);
    h.clock.advance(6);
    expect((await call.beat({ live_attempt: 1 })).body.ending_soon).toEqual({
      ends_in_seconds: 19,
    });
    await call.beat({ live_attempt: 1 });
    await h.sweep();
    expect(await h.eventNames()).toEqual(['started', 'live', 'ending_soon']);
    expect((await h.event('ending_soon')).endsInSeconds).toBe(19);
  });

  it('is announced by the watchdog when no heartbeat comes, also during a drop', async () => {
    const h = await build({
      order: ['tavus'],
      persona: { maxSessionSeconds: 60, endingSoonSeconds: 20 },
    });
    await lose(h);
    h.clock.advance(10);
    await h.sweep();
    expect(await h.eventNames()).toEqual(['started', 'live', 'network_lost', 'ending_soon']);
  });

  it('ends a new browser at the next heartbeat', async () => {
    const h = await build({ order: ['tavus'], heartbeatTimeoutSeconds: 10_000 });
    const call = await h.call();
    h.clock.advance(900);
    expect((await call.beat(BEAT)).status).toBe(410);
    expect((await h.event('ended')).reason).toBe('deadline');
  });

  it.each([
    [1.5, 'deadline'],
    [60, 'ended'],
  ])('is the reason when a browser ends with %s seconds left: %s', async (left, reason) => {
    const h = await build();
    const call = await h.call();
    const session = await call.session();
    session.deadlineAt = addSeconds(h.clock.now, left);
    await call.post('end');
    expect((await h.event('ended')).reason).toBe(reason);
  });
});

describe('a provider that is down', () => {
  it.each([
    [false, {}],
    [true, {}],
    [false, { expected_attempt: 1 }],
    [true, { expected_attempt: 1 }],
  ])('is left after a failed rejoin (held before: %s, %j)', async (isHeld, more) => {
    const h = await build(BOTH);
    const call = isHeld ? await lose(h) : await h.call();
    h.tavus.startErrors.push(new AmbiguousStartError('503'));
    expect((await rejoin(call)).status).toBe(502);
    const second = await call.failover('tavus', 'provider_down', more);
    expect([second.status, second.body.provider]).toEqual([200, 'anam']);
  });

  it('is left at once by a direct failover', async () => {
    const h = await build(BOTH);
    const call = await h.call();
    h.tavus.startErrors.push(new AmbiguousStartError('503'));
    const answer = await call.failover('tavus', 'media_stall', { expected_attempt: 1 });
    expect(answer.body.provider).toBe('anam');
  });

  it('ends the call when it was the last one', async () => {
    const h = await build({ order: ['tavus'] });
    const call = await h.call();
    h.tavus.startError = new Error('refused');
    expect((await rejoin(call)).status).toBe(502);
    expect((await h.event('ended')).reason).toBe('start_failed');
    expect(h.logs.has('network.provider_down')).toBe(true);
  });

  it('lets the call go on with the next one after a definite refusal', async () => {
    const h = await build(BOTH);
    const call = await lose(h);
    h.tavus.startErrors.push(new Error('refused'));
    expect((await rejoin(call)).status).toBe(502);
    expect((await call.session()).reconnectUntil).toBeNull();
    const next = await call.failover('tavus', 'provider_down', { expected_attempt: 1 });
    expect(next.body.provider).toBe('anam');
  });
});

describe('an answer that is lost', () => {
  it('does not stop a rejoin after a longer drop', async () => {
    const h = await build(BOTH);
    const call = await h.call();
    await call.beat(BEAT);
    await rejoin(call);
    h.clock.advance(31);
    await h.sweep();
    expect((await call.beat({ can_rejoin: true })).body.rejoin).toBe(true);
    const again = await rejoin(call);
    expect(again.status, again.text).toBe(200);
  });

  it.each(['replica_left', 'provider_down'])('does not stop a failover for %s', async (reason) => {
    const h = await build(BOTH);
    const call = await h.call();
    await call.beat(BEAT);
    const ask = (): Promise<Answer> => call.failover('tavus', reason, { expected_attempt: 1 });
    expect((await ask()).status).toBe(200);
    h.clock.advance(31);
    await h.sweep();
    expect((await call.beat({ can_rejoin: true })).body.rejoin).toBe(true);
    const again = await ask();
    expect([again.status, again.body.provider]).toEqual([200, 'anam']);
  });

  it('does not refuse a plain failover during the wait', async () => {
    const call = await lose(await build(BOTH));
    const answer = await call.failover('tavus', 'daily_error', { expected_attempt: 1 });
    // The provider was stopped because the browser was away: it stays the same one.
    expect([answer.status, answer.body.provider]).toEqual([200, 'tavus']);
  });

  it.each([false, true])(
    'carries out a manual switch once (answered before: %s)',
    async (isAnswered) => {
      const h = await build(BOTH);
      const call = await h.call();
      await call.beat(BEAT);
      const ask = (): Promise<Answer> =>
        call.failover('tavus', 'manual', { target: 'anam', expected_attempt: 1 });
      if (isAnswered) {
        await ask();
        await call.beat({ can_rejoin: true });
      }
      h.clock.advance(31);
      await h.sweep();
      const moved = await ask();
      expect([moved.status, moved.body.provider]).toEqual([200, 'anam']);
      const session = await call.session();
      expect(session.manualSwitches).toBe(1);
      expect(session.attempts.filter(({ stopState }) => stopState === 'none')).toHaveLength(1);
    },
  );
});
