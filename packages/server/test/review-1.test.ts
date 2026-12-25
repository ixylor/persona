/** Counterpart of `test_review_highs.py`: tokens, unclear starts, shutdown and stored replies. */
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, PersonaServer, type BrainContext, type Session } from '../src/index';
import { newAttempt, newSession } from '../src/models';
import { AmbiguousStartError } from '../src/providers/base';
import { TavusAdapter } from '../src/providers/tavus';
import {
  ANAM_ID,
  build,
  coach,
  connectError,
  DetachedStore,
  errorOf,
  Gate,
  MockHttp,
  never,
  readError,
  sayOk,
  send,
  settle,
  spoken,
  until,
  webhook,
  type Call,
  type Data,
  type Harness,
} from './kit';

const TAVUS: { order: ('anam' | 'tavus')[] } = { order: ['tavus'] };
const BOTH: { order: ('anam' | 'tavus')[] } = { order: ['tavus', 'anam'] };
const UNKNOWN = `ps_${'f'.repeat(26)}`;
const locksOf = (h: Harness): number => h.server.calls.core.state.locks.size;

describe('the token of a call', () => {
  it('is stored only as a hash', async () => {
    const call = await (await build(TAVUS)).call();
    expect(call.token.length).toBeGreaterThanOrEqual(40);
    const session = await call.session();
    expect(session.clientTokenHash).toBe(createHash('sha256').update(call.token).digest('hex'));
    expect(JSON.stringify(session)).not.toContain(call.token);
  });

  it('stays out of printed grants', async () => {
    const h = await build(TAVUS);
    const grant = await h.server.createSession(coach({ failover: TAVUS }));
    expect(inspect(grant)).not.toContain(grant.clientToken);
    expect(JSON.parse(JSON.stringify(grant))).toMatchObject({ client_token: grant.clientToken });
  });

  const routes: [string, string, Data | undefined][] = [
    ['POST', 'heartbeat', undefined],
    ['POST', 'failover', { from_provider: 'tavus', reason: 'manual' }],
    ['POST', 'provider-session', { provider: 'anam', provider_session_id: ANAM_ID }],
    ['POST', 'transcript', { turns: [] }],
    ['POST', 'say', { id: 'a1', text: 'Hi' }],
    ['POST', 'turn', { action: 'hold', turn_id: 't1' }],
    ['POST', 'end', undefined],
    ['GET', '', undefined],
  ];
  it.each(routes)('is needed for %s %s', async (method, route, json) => {
    const h = await build(BOTH);
    const [call, other] = [await h.call(), await h.call()];
    const before = structuredClone(await call.session());
    h.clock.advance(5);
    const path = `/sessions/${call.id}${route && `/${route}`}`;
    for (const token of [null, 'wrong-token-value', other.token]) {
      const answer = await h.send(method, path, { json, token });
      expect([answer.status, answer.body]).toEqual([401, { detail: { error: 'unauthorized' } }]);
    }
    expect(await call.session()).toEqual(before);
    expect([h.tavus.stopped, h.anam.startedPersonas]).toEqual([[], []]);
  });

  it('may be in the body of a beacon that ends the call', async () => {
    const h = await build(TAVUS);
    const call = await h.call();
    const answer = await h.send('POST', `/sessions/${call.id}/end`, {
      body: JSON.stringify({ client_token: call.token }),
      headers: { 'content-type': 'text/plain;charset=UTF-8' },
    });
    expect(answer.body).toEqual({ ok: true, stop: 'confirmed' });
  });

  it('is the same after a failover', async () => {
    const h = await build();
    const call = await h.call();
    for (let i = 0; i < 2; i += 1)
      expect((await call.failover('anam')).body.client_token).toBe(call.token);
    expect((await call.post('end')).status).toBe(200);
  });

  it('is not looked at for an id that cannot exist, and no lock is made', async () => {
    const h = await build(TAVUS);
    expect((await h.post('/sessions/not-a-session/end', undefined, 'x')).status).toBe(404);
    expect((await h.post(`/sessions/${UNKNOWN}/end`, undefined, 'x')).status).toBe(404);
    expect((await h.post(`/sessions/${UNKNOWN}/heartbeat`)).status).toBe(401);
    expect(locksOf(h)).toBe(0);
  });
});

describe('request bodies of the browser', () => {
  it('must be JSON and say so', async () => {
    const h = await build();
    const start = async (body: string, type?: string): Promise<unknown> => {
      const headers = type ? { 'content-type': type } : undefined;
      const answer = await h.send('POST', '/sessions', { body, ...(headers ? { headers } : {}) });
      return [answer.status, errorOf(answer)];
    };
    // Another page can send plain text without asking the browser first.
    expect(await start('{"persona":"coach"}', 'text/plain')).toEqual([
      422,
      'invalid_session_input',
    ]);
    expect(await start('{', 'application/json')).toEqual([422, 'invalid_request']);
    expect(await start('', 'application/json')).toEqual([422, 'invalid_request']);
    expect(await start('{"persona":"coach"}', 'application/json; charset=utf-8')).toEqual([
      200,
      undefined,
    ]);
  });

  it('must say so for a heartbeat too, unless there is no body', async () => {
    const call = await (await build()).call();
    expect((await call.beat()).status).toBe(200);
    expect((await call.post('heartbeat')).status).toBe(200);
    const { server } = await build();
    const text = await send(server, 'POST', `/sessions/${call.id}/heartbeat`, {
      body: '{"quiet_seconds":1}',
      headers: { 'content-type': 'text/plain' },
      token: call.token,
    });
    expect([text.status, (text.body.detail as Data).field]).toEqual([422, 'body']);
  });

  it.each<[Data | null, number, unknown]>([
    [{}, 422, { error: 'persona_required' }],
    [{ persona: 'BAD' }, 422, { field: 'persona' }],
    [{ persona: 'coach', extra: 1 }, 422, { field: 'body' }],
    [{ persona: 'coach', metadata: [] }, 422, { field: 'metadata' }],
    [{ persona: 'coach', metadata: { a: 'x'.repeat(8192) } }, 422, { field: 'metadata' }],
    [{ persona: 'coach', input_mode: 'other' }, 422, { field: 'input_mode' }],
    [null, 422, { error: 'invalid_session_input', field: 'body' }],
  ])('are checked when a call starts (%#)', async (json, status, expected) => {
    const h = await build();
    const answer = await h.send('POST', '/sessions', { json });
    expect(answer.status).toBe(status);
    expect(answer.body.detail ?? answer.body).toMatchObject(expected as object);
    expect(await h.server.listSessions()).toEqual([]);
  });
});

describe('a Tavus start whose outcome is unknown', () => {
  it('stops a call whose id is known, then uses the next provider', async () => {
    const h = await build(BOTH);
    h.tavus.startErrors.push(new AmbiguousStartError('incomplete', 'c9'));
    const call = await h.call();
    expect(call.grant.provider).toBe('anam');
    expect(h.tavus.stopped).toEqual(['c9']);
    expect((await call.session()).attempts[0]).toMatchObject({
      provider: 'tavus',
      providerSessionId: 'c9',
      stopState: 'confirmed',
    });
  });

  it('looks for the call by its marks', async () => {
    const h = await build(BOTH);
    h.tavus.startErrors.push(new AmbiguousStartError('timeout'));
    vi.spyOn(h.tavus, 'listActive').mockImplementation(async () => {
      const [session] = await h.server.store.listActive();
      const attemptKey = session?.attempts[0]?.key ?? null;
      const call = { attemptKey, createdAt: null };
      return [
        { ...call, providerSessionId: 'c-other', sessionId: UNKNOWN },
        { ...call, providerSessionId: 'c-ghost', sessionId: session?.id ?? '' },
      ];
    });
    expect((await h.call()).grant.provider).toBe('anam');
    expect(h.tavus.stopped).toEqual(['c-ghost']); // never the call of another session
  });

  it('keeps the call tracked when it cannot be stopped', async () => {
    const h = await build(TAVUS);
    h.tavus.startErrors.push(new AmbiguousStartError('incomplete', 'c9'));
    h.tavus.stopErrors.set('c9', new Error('down'));
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(502);
    expect(await h.server.listSessions()).toMatchObject([{ stopPending: true }]);
    h.tavus.stopErrors.clear();
    await h.sweep();
    expect(h.tavus.stopped).toEqual(['c9']);
    expect(await h.server.listSessions()).toEqual([]);
  });

  it('is reported when the listing fails too', async () => {
    const h = await build(BOTH);
    h.tavus.startErrors.push(new AmbiguousStartError('timeout'));
    h.tavus.listing = new Error('down');
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(502);
    expect(h.logs.has('provider.start.unreconciled')).toBe(true);
  });

  const start = (reply: Parameters<MockHttp['on']>[2]): Promise<unknown> => {
    const http = new MockHttp().on('POST', 'https://tavusapi.com/v2/conversations', reply);
    const adapter = new TavusAdapter({ apiKey: 'key', fetch: http.fetch });
    const persona = coach();
    return adapter.start(newSession({ id: UNKNOWN, persona, provider: 'tavus' }), persona);
  };

  it.each([
    [readError(), null],
    [{ status: 500 }, null],
    [{ status: 302 }, null],
    [{ text: '<html>' }, null],
    [{ json: ['not', 'an', 'object'] }, null],
    [{ json: { conversation_url: 'https://daily/c9', meeting_token: 'mt' } }, null],
    [{ json: { conversation_id: '../c9' } }, null],
    [{ json: { conversation_id: 'c9', conversation_url: 'https://daily/c9' } }, 'c9'],
    [{ json: { conversation_id: 'c9', meeting_token: 'mt' } }, 'c9'],
  ])('is an answer like %j', async (reply, providerSessionId) => {
    await expect(start(reply)).rejects.toMatchObject({
      name: 'AmbiguousStartError',
      providerSessionId,
    });
  });

  it.each([connectError(), { status: 402 }, { status: 429 }, { status: 400 }])(
    'is not an answer like %j',
    async (reply) => {
      await expect(start(reply)).rejects.not.toBeInstanceOf(AmbiguousStartError);
    },
  );
});

describe('shutdown', () => {
  it('ends the calls and tells the application', async () => {
    const h = await build(TAVUS);
    const call = await h.call();
    await h.server.stop();
    expect(h.tavus.stopped).toEqual(['c1']);
    expect((await call.session()).attempts[0]?.endReason).toBe('shutdown');
    expect(h.events.map(([, { name }]) => name)).toEqual(['started', 'ended']);
  });

  it('takes limited time and logs what is left', async () => {
    const h = await build(TAVUS);
    h.server.setTimings({ shutdownMs: 20 });
    h.tavus.stopGate = new Gate();
    const call = await h.call();
    await h.server.stop();
    expect(h.logs.first('shutdown.drain.incomplete').fields.session_ids).toEqual([call.id]);
    expect(h.tavus.stopped).toEqual([]);
  });

  it('closes the brains once, also when one fails', async () => {
    const close = vi.fn().mockRejectedValueOnce(new Error('broken'));
    const model = { name: 'm', stream: () => sayOk() as never, close };
    const other = { ...model, close: vi.fn() };
    const h = await build({ brains: { a: model, b: model, c: other } });
    await h.server.stop();
    expect(close).toHaveBeenCalledOnce();
    expect(other.close).toHaveBeenCalledOnce();
    expect(h.logs.has('shutdown.brain_close.failed')).toBe(true);
  });

  it('goes on when the store is broken', async () => {
    const h = await build(TAVUS);
    await h.call();
    vi.spyOn(h.server.store, 'listActive').mockRejectedValue(new Error('down'));
    await h.server.stop();
    expect(h.logs.all('shutdown.drain.failed')).toHaveLength(2);
  });
});

it('counts an unreported Anam call until it cannot exist any more', async () => {
  const h = await build({ order: ['anam'], maxConcurrentSessions: 1 });
  h.anam.listing = new Error('down');
  const start = async (): Promise<number> =>
    (await h.post('/sessions', { persona: 'coach' })).status;
  await (await h.call()).post('end');
  expect(await start()).toBe(429);
  h.clock.advance(120 + 900 + 59);
  await h.sweep();
  expect(await start()).toBe(429);
  h.clock.advance(2);
  await h.sweep();
  expect(await start()).toBe(200);
});

describe('replies', () => {
  it('that fail in the middle are kept as cut off', async () => {
    const h = await build({
      async *brain() {
        yield 'par';
        throw new Error('upstream LLM timed out');
      },
      brainKeepaliveSeconds: 0.001,
    });
    const call = await h.call();
    const { text } = await call.ask('Hi');
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(text).toContain('"finish_reason":"stop"');
    expect((await call.history()).at(-1)).toMatchObject({ text: 'par', interrupted: true });
    expect((await h.eventNames()).filter((name) => name === 'error')).toHaveLength(1);
  });

  it('that fail are kept also when a newer turn comes while they are being stored', async () => {
    const gate = new Gate();
    class Slow extends InMemoryStore {
      override async appendTurn(...args: Parameters<InMemoryStore['appendTurn']>): Promise<void> {
        if (args[1].text === 'partial') await gate.opened;
        await super.appendTurn(...args);
      }
    }
    const h = await build({
      store: new Slow(),
      async *brain({ messages }) {
        if (messages.at(-1)?.content === 'one') {
          yield 'partial';
          throw new Error('broken');
        }
        yield 'two';
      },
    });
    const call = await h.call();
    const first = call.ask('one');
    await until(() => h.logs.has('brain.error'));
    const second = call.ask('two');
    await settle();
    gate.open();
    await Promise.all([first, second]);
    await until(async () => (await call.history()).some(({ text }) => text === 'partial'));
    expect(await call.history()).toContainEqual({
      role: 'assistant',
      text: 'partial',
      interrupted: true,
    });
  });

  it('that were cut off are not shown to the brain when the provider retries', async () => {
    const seen: Data[][] = [];
    const h = await build({
      async *brain({ messages }) {
        seen.push(messages.map((message) => ({ ...message })));
        yield 'cut';
        if (seen.length === 1) await never;
        yield ' full';
      },
    });
    const call = await h.call();
    const reply = await call.open('Hi');
    await reply.next();
    expect(await reply.next()).toContain('cut');
    reply.leave();
    await until(async () => (await call.history()).length === 2);
    expect(spoken(await call.ask('Hi'))).toBe('cut full');
    expect(seen[1]).toEqual([{ role: 'user', content: 'Hi' }]);
    expect(await call.history()).toEqual([
      { role: 'user', text: 'Hi', interrupted: false },
      { role: 'assistant', text: 'cut', interrupted: true },
      { role: 'assistant', text: 'cut full', interrupted: false },
    ]);
  });

  it('belong to the provider that asked, also after a failover', async () => {
    let ctx: BrainContext | undefined;
    const h = await build({
      async *brain(context) {
        ctx = context;
        yield 'partial';
        await never;
      },
    });
    const call = await h.call();
    const asked = call.ask('Hi');
    await until(() => ctx);
    await until(() => h.server.calls.core.state.runs.answering(call.id));
    expect((await call.failover('anam')).status).toBe(200);
    expect((await asked).text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(ctx?.cancelled).toBe(true);
    const replies = (await call.session()).history.filter(({ role }) => role === 'assistant');
    expect(replies).toMatchObject([{ provider: 'anam', interrupted: true }]);
  });

  it('that finish after an unnoticed failover count as cut off', async () => {
    const gate = new Gate();
    const h = await build({
      async *brain() {
        yield 'late';
        await gate.opened;
      },
    });
    const call = await h.call();
    const reply = await call.open('Hi');
    await reply.next();
    await reply.next();
    const session = await call.session();
    session.attempts.push(newAttempt('tavus', h.clock.now));
    gate.open();
    await reply.rest();
    expect(session.history.at(-1)).toMatchObject({
      text: 'late',
      provider: 'anam',
      interrupted: true,
    });
  });

  it('are stored before the application hears of them, whatever it does', async () => {
    const stored: number[] = [];
    const h = await build({
      onTranscript: async (id) => {
        stored.push((await h.server.store.get(id))?.history.length ?? -1);
        throw new Error('app hook broke');
      },
    });
    const call = await h.call();
    expect(spoken(await call.ask('Hi'))).toBe('ok');
    await h.idle();
    expect(stored).toEqual([1, 2]);
    expect(h.logs.all('brain.hook.failed')).toHaveLength(2);
    expect(await call.history()).toHaveLength(2);
  });

  it('end although they cannot be stored', async () => {
    class Broken extends InMemoryStore {
      override async appendTurn(...args: Parameters<InMemoryStore['appendTurn']>): Promise<void> {
        if (args[1].role === 'assistant') throw new Error('storage down');
        await super.appendTurn(...args);
      }
    }
    const h = await build({ store: new Broken() });
    const answer = await (await h.call()).ask('Hi');
    expect(answer.text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(h.logs.has('brain.finalize.failed')).toBe(true);
  });

  it.each([true, false])(
    'may come from any iterator, which is closed; works: %s',
    async (works) => {
      const close = vi.fn(async () => {
        if (!works) throw new Error('close broke');
        return { done: true as const, value: undefined };
      });
      const h = await build({
        brain: () => {
          const words = ['x'].values();
          return {
            [Symbol.asyncIterator]: () => ({
              next: async () => words.next() as IteratorResult<string>,
              return: close,
            }),
          };
        },
      });
      const call = await h.call();
      expect(spoken(await call.ask('Hi'))).toBe('x');
      expect(close).toHaveBeenCalledOnce();
      expect((await call.history()).at(-1)?.text).toBe('x');
      expect(h.logs.has('brain.close.failed')).toBe(!works);
    },
  );
});

describe('races with the store', () => {
  it('never let a late heartbeat revive an ended call', async () => {
    const store = new DetachedStore();
    const h = await build({ ...TAVUS, store });
    const call = await h.call();
    const gate = new Gate();
    const get = store.get.bind(store);
    let reads = 0;
    // The first read checks the token. Hold the second one, which is under the lock.
    vi.spyOn(store, 'get').mockImplementation(async (id) => {
      reads += 1;
      const isHeld = reads === 2;
      const session = await get(id);
      if (isHeld) await gate.opened;
      return session;
    });
    const beating = call.beat();
    await until(() => reads === 2);
    const ending = call.post('end');
    gate.open();
    await Promise.all([beating, ending]);
    expect((await call.session()).status).toBe('ended');
    expect(h.tavus.stopped).toEqual(['c1']);
  });

  it('do not lose a webhook that could not be handled', async () => {
    const h = await build(TAVUS);
    const call = await h.call();
    vi.spyOn(h.server.store, 'update').mockRejectedValueOnce(new Error('storage down'));
    const event = { conversation_id: 'c1', event_type: 'system.shutdown', timestamp: 't1' };
    expect((await webhook(h, event)).status).toBe(500);
    expect((await webhook(h, event)).status).toBe(200);
    expect((await call.session()).attempts[0]?.stopState).toBe('confirmed');
  });
});

describe('cleaning up', () => {
  it('goes on after a listing and a stop that fail', async () => {
    const h = await build();
    h.anam.listing = new Error('anam outage');
    const createdAt = new Date(h.clock.now.getTime() - 7_200_000);
    h.tavus.listing = ['t-old-1', 't-old-2'].map((providerSessionId, index) => ({
      providerSessionId,
      sessionId: `ps_${String(index + 1).repeat(26)}`,
      attemptKey: null,
      createdAt,
    }));
    h.tavus.stopErrors.set('t-old-1', new Error('slow'));
    await h.sweep();
    expect(h.tavus.stopped).toEqual(['t-old-2']);
    expect(h.logs.has('sweeper.list.failed')).toBe(true);
    expect(h.logs.has('sweeper.orphan_stop_failed')).toBe(true);
    expect(await h.event('orphan_ended')).toBeDefined();
  });

  it.each([
    [3720, []],
    [3721, ['orphan']],
    [null, []],
  ])(
    'touches an unknown call only when it is older than any call can be: %s',
    async (age, stopped) => {
      const h = await build();
      h.tavus.listing = [
        {
          providerSessionId: 'orphan',
          sessionId: UNKNOWN,
          attemptKey: null,
          createdAt: age === null ? null : new Date(h.clock.now.getTime() - age * 1000),
        },
      ];
      await h.sweep();
      expect(h.tavus.stopped).toEqual(stopped);
      expect(h.logs.has('sweeper.untracked_session')).toBe(stopped.length === 0);
    },
  );

  it('goes on after a session that fails', async () => {
    const h = await build(TAVUS);
    const [first] = [await h.call(), await h.call()];
    h.clock.advance(31);
    const get = h.server.store.get.bind(h.server.store);
    vi.spyOn(h.server.store, 'get').mockImplementation((id): Promise<Session | null> =>
      id === first.id ? Promise.reject(new Error('store glitch')) : get(id),
    );
    await h.server.calls.sweeper.sweepSessions();
    expect(h.tavus.stopped).toEqual(['c2']);
    expect(h.logs.has('sweeper.session.failed')).toBe(true);
    vi.restoreAllMocks();
  });

  it('leaves no lock behind', async () => {
    const h = await build(TAVUS);
    const call: Call = await h.call();
    await call.beat();
    await call.post('end');
    await h.sweep();
    expect(locksOf(h)).toBe(0);
  });
});

it('keeps a call alive while heartbeats come', async () => {
  const h = await build(TAVUS);
  const call = await h.call();
  for (let i = 0; i < 3; i += 1) {
    h.clock.advance(20);
    expect((await call.beat()).status).toBe(200);
    await h.sweep();
  }
  expect((await call.session()).lastHeartbeatAt).toEqual(h.clock.now);
  h.clock.advance(31);
  await h.sweep();
  expect(await call.session()).toMatchObject({ status: 'ended', endReason: 'heartbeat_lost' });
  expect(h.logs.has('watchdog.heartbeat_lost')).toBe(true);
});

it('fails early without a PAL for Tavus', () => {
  const persona = coach({ providers: { tavus: { palId: null } } });
  const options = {
    personas: [persona],
    brain: sayOk,
    publicBaseUrl: 'https://host',
    brainSecret: 's',
    anamApiKey: 'k',
    anamLlmId: 'l',
    tavusApiKey: 'k',
    tavusCallbackSecret: 'cb',
  };
  expect(() => new PersonaServer(options)).toThrow(/pal_id missing; run ixylor-persona setup/);
});
