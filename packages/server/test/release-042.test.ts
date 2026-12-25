/** Counterpart of `test_release_042.py`: what the review of 0.4.1 found. */
import { describe, expect, it, vi } from 'vitest';
import type { BrainContext } from '../src/index';
import { pttTextHash } from '../src/brain';
import { cameraFor, cameraPreference } from '../src/persona';
import { AnamAdapter } from '../src/providers/anam';
import { AmbiguousStartError } from '../src/providers/base';
import { TavusAdapter } from '../src/providers/tavus';
import { FakeProviderAdapter } from '../src/testing';
import {
  ANAM_ID,
  build,
  coach,
  errorOf,
  Gate,
  MockHttp,
  never,
  recordingBrain,
  spoken,
  transcriptEvent,
  until,
  webhook,
  type Answer,
  type Data,
} from './kit';

describe('failover', () => {
  it('compares the attempt before it repeats a grant or switches', async () => {
    const h = await build();
    const call = await h.call();
    const ask = (more: Data = {}): Promise<Answer> =>
      call.post('failover', {
        from_provider: 'anam',
        reason: 'manual',
        target: 'tavus',
        expected_attempt: 1,
        ...more,
      });
    const switched = await ask();
    expect(switched.status).toBe(200);
    expect((await ask()).body).toEqual(switched.body);
    const different = await ask({ reason: 'stall' });
    const returned = await call.failover('tavus', 'manual', { expected_attempt: 2 });
    expect(returned.body.attempt).toBe(3);
    for (const answer of [different, await ask()])
      expect([answer.status, answer.body]).toEqual([409, { detail: { error: 'stale_attempt' } }]);
    expect((await call.session()).attempts).toHaveLength(3);
    expect(h.tavus.stopped).toEqual(['c1']);
  });

  it('that ends the call reports it once', async () => {
    const h = await build();
    const call = await h.call();
    h.tavus.startError = new AmbiguousStartError('response lost', 'c1');
    h.tavus.stopErrors.set('c1', new Error('stop unavailable'));
    const answer = await call.failover('anam');
    expect([answer.status, errorOf(answer)]).toEqual([502, 'providers_failed']);
    expect((await call.get()).body.status).toBe('ended');
    await call.post('end');
    expect((await h.eventNames()).filter((name) => name === 'ended')).toHaveLength(1);
  });

  it('takes no push-to-talk commit along', async () => {
    const { seen, brain } = recordingBrain('Hello');
    const h = await build({ brain, persona: { input: { mode: 'push_to_talk' } } });
    const call = await h.call();
    await call.commit('hello');
    await call.failover('anam');
    expect(spoken(await call.ask('hello'))).toBe('');
    expect(seen).toEqual([]);
  });
});

describe('stops at the providers', () => {
  const conversation = 'https://tavusapi.com/v2/conversations/c1';
  it.each([
    [{ json: { status: 'ended' } }, true],
    [{ status: 404 }, true],
    [{ json: { status: 'active' } }, false],
    [{ status: 500 }, false],
  ])('are confirmed after a 400 of Tavus only by its state (%#)', async (state, isStopped) => {
    const http = new MockHttp()
      .on('POST', `${conversation}/end`, { status: 400, json: { message: 'could not be ended' } })
      .on('GET', conversation, state);
    const stopping = new TavusAdapter({ apiKey: 'key', fetch: http.fetch }).stop('c1');
    if (isStopped) await stopping;
    else await expect(stopping).rejects.toMatchObject({ status: 400 });
    expect(http.to('GET', conversation)).toHaveLength(1);
  });

  it('never ask Anam without a pause, whatever Retry-After says', async () => {
    for (const retryAfter of ['0', '-5', 'Wed, 21 Oct 2026 07:28:00 GMT']) {
      const waits: number[] = [];
      const http = new MockHttp().on('POST', /\/stop$/, {
        status: 503,
        headers: { 'retry-after': retryAfter },
      });
      const sleep = async (ms: number): Promise<void> => void waits.push(ms);
      const anam = new AnamAdapter({ apiKey: 'key', fetch: http.fetch, sleep });
      await expect(anam.stop('a1')).rejects.toMatchObject({ status: 503 });
      expect(http.calls.length).toBe(33);
      expect(Math.min(...waits)).toBeGreaterThanOrEqual(250);
    }
  });

  it('are logged with the attempt that was stopped', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.latestKey.set(call.id, (await call.session()).attempts[0]?.key ?? null);
    await call.failover('anam');
    h.anam.owned.set(ANAM_ID, call.id);
    await call.register();
    expect(h.logs.all('provider.stop.ok').map(({ fields }) => fields.attempt)).toEqual([1]);
  });
});

describe('the watchdog', () => {
  it('never waits for a provider listing', async () => {
    const h = await build();
    vi.spyOn(h.anam, 'listActive').mockReturnValue(never);
    await h.server.calls.sweeper.sweepSessions();
  });

  it('gives a listing limited time', async () => {
    const h = await build();
    h.server.setTimings({ listingTimeoutMs: 5 });
    vi.spyOn(h.anam, 'listActive').mockReturnValue(never);
    await h.sweep();
    expect(h.logs.first('sweeper.list.failed').fields).toMatchObject({
      provider: 'anam',
      error_class: 'TimeoutError',
    });
  });
});

describe('replies', () => {
  it('that wait when the call ends never start', async () => {
    const { seen, brain } = recordingBrain('Too late');
    const call = await (await build({ brain })).call();
    const reply = await call.open('Hi');
    await call.post('end');
    expect(await reply.rest()).not.toContain('Too late');
    expect(seen).toEqual([]);
    expect((await call.history()).map(({ role }) => role)).toEqual(['user']);
  });

  it('are not built on what the browser reported, nor pushed out by it', async () => {
    const { seen, brain } = recordingBrain('Hello');
    const call = await (await build({ brain })).call();
    await call.ask('remember me');
    const turn = { role: 'user', text: 'untrusted', provider: 'anam' };
    const turns = Array.from({ length: 50 }, () => turn);
    for (let i = 0; i < 11; i += 1)
      expect((await call.post('transcript', { turns })).status).toBe(200);
    await call.ask('next');
    expect(seen.at(-1)?.messages).toEqual([
      { role: 'user', content: 'remember me' },
      { role: 'assistant', content: 'Hello' },
      { role: 'user', content: 'next' },
    ]);
    expect((await call.post('transcript', { turns: [...turns, turn] })).status).toBe(422);
  });

  it.each([true, false])('give way to a newer turn; already speaking: %s', async (isSpeaking) => {
    const gate = new Gate();
    let isAsked = false;
    const h = await build({
      async *brain(ctx: BrainContext) {
        if (ctx.messages.at(-1)?.content === 'new') {
          yield 'New answer';
          return;
        }
        if (isSpeaking) yield 'Half an answer';
        isAsked = true;
        await gate.opened;
        yield 'Old answer';
      },
    });
    const call = await h.call();
    const old = call.ask('old');
    await until(() => isAsked);
    expect(spoken(await call.ask('new'))).toBe('New answer');
    gate.open();
    await old;
    expect((await call.history()).map(({ text, interrupted }) => [text, interrupted])).toEqual([
      ['old', false],
      ...(isSpeaking ? [['Half an answer', true]] : []),
      ['new', false],
      ['New answer', false],
    ]);
  });

  it.each(['hands_free', 'push_to_talk'])(
    'that are cut off still report what the user said (%s)',
    async (mode) => {
      let isSpeaking = false;
      const h = await build({
        persona: { input: { mode } },
        async *brain(ctx: BrainContext) {
          if (ctx.messages.at(-1)?.content === 'first') {
            yield 'Half';
            isSpeaking = true;
            await never;
          }
          yield 'Whole';
        },
      });
      const call = await h.call();
      await call.commit('first', 't1');
      const first = call.ask('first');
      await until(() => isSpeaking);
      await call.commit('second', 't2');
      await call.ask('second');
      await first;
      await h.idle();
      expect(h.turns.map(({ role, text }) => [role, text])).toEqual([
        ['user', 'first'],
        ['user', 'second'],
        ['assistant', 'Whole'],
      ]);
    },
  );
});

it('uses a commit from a store that did not keep its attempt key', async () => {
  const h = await build({ persona: { input: { mode: 'push_to_talk' } } });
  const call = await h.call();
  await call.commit('hello');
  const [commit] = (await call.session()).pttCommits;
  if (commit) Reflect.deleteProperty(commit, 'attemptKey');
  expect(await h.server.calls.pushToTalk.consume(call.id, pttTextHash('hello'))).toBe('t1');
});

describe('request bodies', () => {
  const chunks = (): ReadableStream<Uint8Array> => {
    let left = 80;
    return new ReadableStream({
      pull(controller) {
        if (left === 0) controller.close();
        else controller.enqueue(new Uint8Array(65_536).fill(32));
        left -= 1;
      },
    });
  };

  it.each(['sessions', 'end', 'turn', 'transcript', 'heartbeat', 'brain', 'webhook'])(
    'have a limit for %s, also without a length',
    async (route) => {
      const h = await build();
      const call = await h.call();
      const path =
        {
          sessions: '/sessions',
          brain: '/brain/chat/completions',
          webhook: '/webhooks/tavus',
        }[route] ?? `/sessions/${call.id}/${route}`;
      const response = await h.server.fetch(
        new Request(`http://test/persona${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(route === 'end' || route === 'webhook'
              ? {}
              : { authorization: `Bearer ${route === 'brain' ? 'brain-secret' : call.token}` }),
          },
          body: chunks(),
          duplex: 'half',
        } as RequestInit),
      );
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({
        detail: { error: route === 'webhook' ? 'webhook_too_large' : 'request_too_large' },
      });
    },
  );
});

it('never logs a token the caller sent as something else', async () => {
  const h = await build({ persona: { input: { mode: 'push_to_talk' } } });
  const call = await h.call();
  await call.commit('hello', call.token);
  await call.ask('hello');
  expect((await call.failover('anam', call.token)).status).toBe(200);
  expect(h.logs.text).not.toContain(call.token);
  expect(h.logs.first('failover.triggered').fields.reason).toBe('other');
});

it('shows only public fields of an attempt', async () => {
  const { body } = await (await (await build()).call()).get();
  expect(Object.keys((body.attempts as Data[])[0] ?? {}).sort()).toEqual([
    'end_reason',
    'ended_at',
    'provider',
    'provider_session_id',
    'started_at',
  ]);
});

describe('Tavus webhooks', () => {
  const event = transcriptEvent([
    ['user', 'first'],
    ['assistant', 'second'],
  ]);

  it('are asked for again until the call is known', async () => {
    const h = await build({ order: ['tavus'] });
    const early = await webhook(h, event);
    expect([early.status, errorOf(early)]).toEqual([503, 'webhook_pending']);
    const call = await h.call();
    expect((await webhook(h, event)).status).toBe(200);
    expect((await call.history()).map(({ text }) => text)).toEqual(['first', 'second']);
  });

  it('go on where an earlier delivery broke off', async () => {
    const h = await build({ order: ['tavus'] });
    const call = await h.call();
    const gate = new Gate();
    let isAtSecond = false;
    const append = h.server.store.appendTurn.bind(h.server.store);
    vi.spyOn(h.server.store, 'appendTurn').mockImplementation(async (id, turn) => {
      if (turn.text === 'second' && !isAtSecond) {
        isAtSecond = true;
        await gate.opened;
        throw new Error('store temporarily unavailable');
      }
      await append(id, turn);
    });
    const original = webhook(h, event);
    await until(() => isAtSecond);
    expect((await webhook(h, event)).status).toBe(503);
    gate.open();
    expect((await original).status).toBe(500);
    expect((await webhook(h, event)).status).toBe(200);
    expect((await call.history()).map(({ text }) => text)).toEqual(['first', 'second']);
  });
});

it('tells the camera setting from what the providers can do', () => {
  const persona = coach({ failover: { order: ['anam'] }, input: { camera: 'optional' } });
  expect(cameraPreference(persona)).toBe('optional');
  expect(cameraFor(persona, ['anam'])).toBe('off');
  expect(cameraFor(persona, ['anam', 'tavus'])).toBe('optional');
});

describe('warnings', () => {
  it('about a missing user id come once', async () => {
    const h = await build({ maxSessionsPerUser: 1, authorize: () => ({ user_id: 123 }) });
    await h.call();
    await h.call();
    expect(h.logs.all('security.user_id_missing')).toHaveLength(1);
  });

  it('tell when a prompt for this server also goes to Anam', async () => {
    const h = await build({
      persona: { providers: { anam: { brain: 'provider', llmId: 'llm' } } },
    });
    expect(h.logs.all('security.hosted_anam_prompt')).toHaveLength(1);
    expect(h.logs.text).not.toContain('calm coach');
  });
});

describe('an Anam call that is only a token yet', () => {
  it.each(['after_switch', 'after_end', 'never'])('is accounted for: %s', async (when) => {
    const anam = new FakeProviderAdapter('anam', { tokenOnly: true });
    const h = await build({
      adapters: { anam, tavus: new FakeProviderAdapter('tavus') },
      maxConcurrentSessions: when === 'after_switch' ? 2 : 1,
    });
    const call = await h.call();
    expect(anam.started.size).toBe(0);
    const moved = await call.failover('anam');
    if (when === 'after_switch') expect(moved.status).toBe(200);
    else {
      expect([moved.status, errorOf(moved)]).toEqual([429, 'budget_exceeded']);
      expect((await call.post('end')).body.stop).toBe('pending');
    }
    const [attempt] = (await call.session()).attempts;
    expect(attempt?.stopState).toBe('pending');
    if (when === 'never') {
      expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(429);
      h.clock.advance(7200);
      await h.sweep();
      expect((await call.session()).attempts[0]?.stopState).toBe('abandoned');
      return;
    }
    const { session_token: token } = call.grant.credentials as { session_token: string };
    const id = anam.openAnamSession(token);
    expect((await call.register(id)).status).toBe(200);
    expect(anam.stopped).toEqual(new Set([id]));
    expect((await call.session()).attempts[0]?.stopState).toBe('confirmed');
  });
});
