/** Counterpart of `test_release_043.py`: places in the budget, slow failovers and shutdown. */
import { describe, expect, it, vi } from 'vitest';
import { buildPersona, type SessionGrant } from '../src/index';
import { FakeProviderAdapter } from '../src/testing';
import { ANAM_ID, build, never, spoken, until, type Call, type Harness } from './kit';

const persona = buildPersona({
  prompt: 'p',
  providers: ['anam'],
  anam: { avatarId: 'a', voiceId: 'v' },
});
const tokenOf = ({ credentials }: SessionGrant): string =>
  credentials.type === 'anam' ? credentials.session_token : '';
const discover = async (h: Harness): Promise<void> => {
  await h.server.calls.sweeper.discover();
  await h.server.calls.sweeper.sweepSessions();
};

describe('the place of an Anam call that nobody opened', () => {
  const start = async (options = {}): Promise<{ h: Harness; anam: FakeProviderAdapter }> => {
    const anam = new FakeProviderAdapter('anam', { tokenOnly: true });
    return { anam, h: await build({ personas: [], adapters: { anam }, ...options }) };
  };

  it('is free once its token expired', async () => {
    const { h } = await start({ maxSessionsPerUser: 1 });
    const grant = await h.server.createSession(persona, { userId: 'u1' });
    expect(await h.server.endSession(grant.sessionId)).toBe('pending');
    h.clock.advance(100); // the token still works: keep the place
    await discover(h);
    expect(await h.server.listSessions()).toHaveLength(1);
    h.clock.advance(90);
    await discover(h);
    expect(await h.server.listSessions()).toEqual([]);
    expect(h.logs.has('provider.stop.abandoned_unbound')).toBe(true);
    await h.server.createSession(persona, { userId: 'u1' });
  });

  it.each(['fails', 'shows the call'])('is kept while the listing %s', async (listing) => {
    const { h, anam } = await start();
    const grant = await h.server.createSession(persona);
    if (listing === 'fails') vi.spyOn(anam, 'listActive').mockRejectedValue(new Error('down'));
    else {
      anam.openAnamSession(tokenOf(grant));
      vi.spyOn(anam, 'stop').mockRejectedValue(new Error('stop failed'));
    }
    await h.server.endSession(grant.sessionId);
    h.clock.advance(300);
    await discover(h);
    expect((await h.server.listSessions()).map(({ stopPending }) => stopPending)).toEqual([true]);
    vi.restoreAllMocks();
  });
});

/** A call whose Anam session the browser has opened and reported. */
async function opened(h: Harness): Promise<Call> {
  const call = await h.call();
  h.anam.owned.set(ANAM_ID, call.id);
  await call.register();
  return call;
}

describe('a slow old provider', () => {
  it('does not make the browser look lost', async () => {
    const h = await build();
    const call = await opened(h);
    vi.spyOn(h.anam, 'stop').mockImplementation(async () => {
      h.clock.advance(25);
    });
    h.clock.advance(9); // the last heartbeat was 9 seconds ago
    expect((await call.failover('anam', 'stall', { expected_attempt: 1 })).status).toBe(200);
    await h.sweep();
    expect((await call.session()).status).toBe('active');
  });

  it('holds up a failover for a short time only', async () => {
    const h = await build();
    h.server.setTimings({ failoverStopMs: 20 });
    const call = await opened(h);
    const stop = vi.spyOn(h.anam, 'stop').mockReturnValue(never);
    expect((await call.failover('anam')).status).toBe(200);
    expect(await h.server.listSessions()).toMatchObject([{ stopPending: true }]);
    stop.mockRestore();
    await h.sweep();
    expect(h.anam.stopped).toEqual([ANAM_ID]);
  });
});

it.each([false, true])(
  'repeats a dropped push-to-talk request once, unless a newer turn came: %s',
  async (isNewer) => {
    const h = await build({
      persona: { input: { mode: 'push_to_talk' } },
      async *brain(ctx) {
        yield `Answer to ${ctx.messages.at(-1)?.content ?? ''}`;
      },
    });
    const call = await h.call();
    await call.commit('first');
    const dropped = await call.open('first');
    await dropped.next();
    await dropped.next();
    dropped.leave();
    await until(() => !h.server.calls.core.state.runs.answering(call.id));
    if (isNewer) {
      await call.commit('second', 't2');
      expect(spoken(await call.ask('second'))).toBe('Answer to second');
    }
    expect(spoken(await call.ask('first'))).toBe(isNewer ? '' : 'Answer to first');
    const said = (await call.history()).filter(({ role }) => role === 'user');
    expect(said.map(({ text }) => text)).toEqual(isNewer ? ['first', 'second'] : ['first']);
  },
);

it('cuts off slow brains together at shutdown', async () => {
  let started = 0;
  const h = await build({
    async *brain() {
      started += 1;
      yield 'x';
      await never;
    },
  });
  const calls = [await h.call(), await h.call(), await h.call()];
  const asked = calls.map((call) => call.ask('Hi'));
  await until(() => started === 3);
  const begun = performance.now();
  await h.server.stop();
  await Promise.all(asked);
  expect(performance.now() - begun).toBeLessThan(1000);
  for (const call of calls)
    expect((await call.history()).at(-1)).toMatchObject({ text: 'x', interrupted: true });
});

it('stops the provider even when the end cannot be saved', async () => {
  const h = await build();
  const call = await opened(h);
  const update = vi.spyOn(h.server.store, 'update').mockRejectedValue(new Error('read only'));
  await expect(h.server.endSession(call.id)).rejects.toThrow('read only');
  expect(h.anam.stopped).toEqual([ANAM_ID]);
  update.mockRestore();
  expect(await h.server.endSession(call.id)).toBe('confirmed');
});
