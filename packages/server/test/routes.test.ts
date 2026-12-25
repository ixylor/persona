/** Counterpart of `test_review_focused.py`: the routes at the edges of the server. */
import { describe, expect, it, vi } from 'vitest';
import type { PersonaServer } from '../src/index';
import { newSession } from '../src/models';
import { AnamAdapter } from '../src/providers/anam';
import { TavusAdapter } from '../src/providers/tavus';
import {
  ANAM_ID,
  build,
  coach,
  DetachedStore,
  errorOf,
  Gate,
  MockHttp,
  Provider,
  recordingBrain,
  spoken,
  transcriptEvent,
  webhook,
  type Data,
  type Harness,
} from './kit';

const SID = `ps_${'a'.repeat(26)}`;
const API = 'https://api.anam.ai/v1';

/** A server whose Anam adapter is the real one, with mocked HTTP. */
async function withRealAnam(http: MockHttp): Promise<Harness> {
  http
    .on('GET', /\/v1\/(avatars|voices)\//, { json: {} })
    .on('GET', `${API}/llms/llm`, { json: { urls: [{ url: 'https://host/persona/brain' }] } })
    .on('GET', `${API}/sessions`, { json: { data: [], meta: { next: null, lastPage: 1 } } });
  return build({
    adapters: {
      anam: new AnamAdapter({ apiKey: 'key', llmId: 'llm', fetch: http.fetch }),
      tavus: new Provider('tavus'),
    },
  });
}

describe('the brain route', () => {
  it('gives the new turn to the brain also from a store that copies', async () => {
    const { seen, brain } = recordingBrain('ok');
    const call = await (await build({ brain, store: new DetachedStore() })).call();
    await call.ask('Hi');
    expect(seen[0]?.messages).toEqual([{ role: 'user', content: 'Hi' }]);
  });

  it('sends exactly the chunks of the OpenAI format', async () => {
    const { brain } = recordingBrain('Hello', ' world');
    const { text } = await (await (await build({ brain })).call()).ask('Hi');
    const frames = text.split('\n\n').filter(Boolean);
    expect(frames.pop()).toBe('data: [DONE]');
    const chunks = frames.map((frame) => JSON.parse(frame.slice(6)) as Data);
    expect(new Set(chunks.map(({ id }) => id)).size).toBe(1);
    expect(chunks[0]).toMatchObject({ object: 'chat.completion.chunk', model: 'm' });
    expect(chunks.flatMap(({ choices }) => choices)).toEqual([
      { index: 0, delta: { role: 'assistant' }, finish_reason: null },
      { index: 0, delta: { content: 'Hello' }, finish_reason: null },
      { index: 0, delta: { content: ' world' }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: 'stop' },
    ]);
  });

  it('keeps the connection alive while the brain thinks', async () => {
    const gate = new Gate();
    setTimeout(gate.open, 40);
    const h = await build({
      brainKeepaliveSeconds: 0.005,
      async *brain() {
        await gate.opened;
        yield 'done';
      },
    });
    const { text } = await (await h.call()).ask('Hi');
    expect(text).toContain(': keepalive\n\n');
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('refuses unknown and ended calls without asking the brain', async () => {
    const { seen, brain } = recordingBrain('ok');
    const h = await build({ brain });
    const call = await h.call();
    const body = JSON.stringify(await call.brainBody('Hi'));
    const unknown = JSON.parse(body.replace(call.id, `ps_${'f'.repeat(26)}`)) as Data;
    expect((await h.brain(unknown)).status).toBe(404);
    await call.post('end');
    const ended = await h.brain(JSON.parse(body) as Data);
    expect([ended.status, ended.body]).toEqual([410, { error: 'session_ended' }]);
    expect(seen).toEqual([]);
  });

  it('never shows its marker to the brain', async () => {
    const { seen, brain } = recordingBrain('ok');
    await (await (await build({ brain })).call()).ask('Hi');
    expect(JSON.stringify(seen[0]?.messages)).not.toMatch(/psdk|voice avatar/);
  });

  it('stores a turn once that comes again within two seconds', async () => {
    const { seen, brain } = recordingBrain('ok');
    const call = await (await build({ brain })).call();
    expect([await call.ask('Hi'), await call.ask('Hi')].map(spoken)).toEqual(['ok', 'ok']);
    expect(seen).toHaveLength(1);
    expect(await call.history()).toHaveLength(2);
  });

  it('removes perception tags only for Tavus', async () => {
    const { seen, brain } = recordingBrain('ok');
    const call = await (await build({ brain })).call();
    const text = '<user_mood>blue</user_mood> hi';
    await call.ask(text);
    await call.failover('anam');
    await call.ask(text);
    expect(seen.map(({ messages }) => messages.at(-1)?.content)).toEqual([text, 'hi']);
  });
});

describe('what the application adds', () => {
  it('reaches the brain apart from what the browser sent', async () => {
    const { seen, brain } = recordingBrain('ok');
    const user = { user_id: 'u1', nested: { a: 1 } };
    const h = await build({
      brain,
      authorize: () => user,
      persona: { metadata: { role: 'coach' } },
    });
    const call = await h.call({ metadata: { role: 'admin', auth: 'fake', extra: 1 } });
    user.nested.a = 2;
    await call.ask('Hi');
    expect(seen[0]?.metadata).toEqual({ role: 'coach', extra: 1 });
    expect(seen[0]?.auth).toEqual({ user_id: 'u1', nested: { a: 1 } });
    expect(Object.isFrozen(seen[0]?.auth)).toBe(true);
    expect(JSON.stringify((await call.get()).body)).not.toContain('u1');
  });

  it('may hold something that cannot be copied', async () => {
    const { seen, brain } = recordingBrain('ok');
    const lookup = (): string => 'found';
    const h = await build({ brain, authorize: () => ({ user_id: 'u1', lookup }) });
    await (await h.call()).ask('Hi');
    expect(seen[0]?.auth?.lookup).toBe(lookup);
  });
});

describe('tuning for push to talk', () => {
  const pttOf = async (persona: Data, order: ('anam' | 'tavus')[]): Promise<unknown> => {
    const { grant } = await (await build({ persona, order })).call();
    return (grant.client_config as Data).ptt;
  };

  it('is part of the grant', async () => {
    expect(await pttOf({}, ['anam', 'tavus'])).toEqual({
      anam: {
        push_to_talk: {
          endOfSpeechSensitivity: 0.5,
          silenceBeforeAutoEndTurnSeconds: 0.8,
          silenceBeforeSkipTurnSeconds: 0,
        },
        hands_free: {
          endOfSpeechSensitivity: 0.5,
          silenceBeforeAutoEndTurnSeconds: 5,
          silenceBeforeSkipTurnSeconds: 15,
        },
      },
      tavus: { participant_pause_sensitivity: 'high' },
    });
  });

  it('has defaults and only the providers of the order', async () => {
    expect(await pttOf({ providers: { anam: { voiceDetection: null } } }, ['anam'])).toEqual({
      anam: {
        push_to_talk: {
          endOfSpeechSensitivity: 0.7,
          silenceBeforeAutoEndTurnSeconds: 0.8,
          silenceBeforeSkipTurnSeconds: 0,
        },
        hands_free: { silenceBeforeAutoEndTurnSeconds: 5, silenceBeforeSkipTurnSeconds: 15 },
      },
    });
  });
});

describe('starting and changing the provider', () => {
  it('uses the next one when Anam has no capacity', async () => {
    const http = new MockHttp().on('POST', `${API}/auth/session-token`, { status: 429 });
    const h = await withRealAnam(http);
    expect((await h.call()).grant.provider).toBe('tavus');
  });

  it('says what happened when no provider starts', async () => {
    const h = await build();
    h.anam.startError = h.tavus.startError = new Error('private reason');
    const answer = await h.post('/sessions', { persona: 'coach' });
    expect(answer.status).toBe(502);
    expect(answer.body.detail).toEqual({
      error: 'providers_failed',
      message: 'No provider could start the session.',
      details: [
        { provider: 'anam', code: 'failover' },
        { provider: 'tavus', code: 'failover' },
      ],
    });
    expect(await h.server.listSessions()).toEqual([]);
  });

  it('repeats the grant of a failover that is asked twice', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.owned.set(ANAM_ID, call.id);
    await call.register();
    const first = await call.failover('anam');
    expect(first.body.provider).toBe('tavus');
    expect((await call.failover('anam')).body).toEqual(first.body);
    expect([h.anam.stopped, h.tavus.started]).toEqual([[ANAM_ID], ['c1']]);
  });

  it('moves to the provider the user chose, also back', async () => {
    const call = await (await build()).call();
    const there = await call.failover('anam', 'manual', { target: 'tavus' });
    expect(there.body.provider).toBe('tavus');
    const back = await call.failover('tavus', 'manual');
    expect(back.body).toMatchObject({ provider: 'anam', attempt: 3 });
  });

  it.each([
    ['anam', 'manual', { target: 'anam' }, 409],
    ['anam', 'stall', { target: 'other' }, 409],
    ['anam', 'stall', { target: '' }, 422],
    ['anam', 'stall', { expected_attempt: '1' }, 422],
    ['', 'stall', {}, 422],
  ])('refuses %s %s %j with %i', async (from, reason, more, status) => {
    const h = await build();
    expect((await (await h.call()).failover(from, reason, more)).status).toBe(status);
    expect(h.tavus.started).toEqual([]);
  });

  it('refuses a failover after the last provider and after the end', async () => {
    const h = await build();
    const call = await h.call();
    await call.failover('anam');
    const last = await call.failover('tavus');
    expect([last.status, errorOf(last)]).toEqual([409, 'no_provider_left']);
    await call.post('end');
    expect((await call.failover('tavus')).status).toBe(410);
  });

  it('limits manual switches', async () => {
    const call = await (await build({ maxSwitchesPerSession: 1 })).call();
    expect((await call.failover('anam', 'manual')).status).toBe(200);
    const refused = await call.failover('tavus', 'manual');
    expect([refused.status, errorOf(refused)]).toEqual([429, 'switch_limit_reached']);
  });
});

describe('the transcript of Anam', () => {
  it.each(['end', 'failover'])('is read in the background after the %s', async (action) => {
    const http = new MockHttp()
      .on('POST', `${API}/auth/session-token`, { json: { sessionToken: 'tok' } })
      .on('POST', `${API}/sessions/${ANAM_ID}/stop`, {})
      .on('GET', `${API}/sessions/${ANAM_ID}/transcript`, {
        json: { messages: [{ role: 'user', message: 'provider words' }] },
      });
    const h = await withRealAnam(http);
    const call = await h.call();
    const [attempt] = (await call.session()).attempts;
    http.on('GET', `${API}/sessions/${ANAM_ID}`, {
      json: {
        clientLabel: 'ixylor-persona',
        personaConfig: { systemPrompt: `[[psdk:${call.id}.${attempt?.key ?? ''}]]` },
      },
    });
    expect((await call.register()).status).toBe(200);
    if (action === 'end') await call.post('end');
    else await call.failover('anam');
    await h.idle();
    expect((await call.session()).history).toMatchObject([
      { text: 'provider words', source: 'provider' },
    ]);
  });
});

describe('Tavus webhooks', () => {
  const tavus: { order: 'tavus'[] } = { order: ['tavus'] };

  it.each([
    [{ signature: 'bad' }, 401],
    [{ signature: null }, 401],
    [{ signature: '' }, 401],
    [{ raw: '{invalid' }, 400],
    [{ raw: 'null' }, 400],
  ])('are refused when they are wrong: %j', async (options, status) => {
    const h = await build(tavus);
    expect((await webhook(h, {}, options)).status).toBe(status);
    expect(h.logs.has('webhook.rejected')).toBe(true);
  });

  it('of other kinds are accepted and ignored', async () => {
    const h = await build(tavus);
    const event = { conversation_id: 'c1', event_type: 'noop', timestamp: 'one' };
    expect((await webhook(h, event)).body).toEqual({ ok: true });
  });

  it('need a conversation id', async () => {
    const h = await build(tavus);
    const answer = await webhook(h, { event_type: 'system.shutdown', timestamp: 1 });
    expect([answer.status, errorOf(answer)]).toEqual([400, 'invalid_webhook']);
  });

  it('are handled once, also without a timestamp', async () => {
    const h = await build(tavus);
    const call = await h.call();
    for (const timestamp of ['one', undefined]) {
      const event = transcriptEvent([['user', `hello ${String(timestamp)}`]], { timestamp });
      await webhook(h, event);
      await webhook(h, event);
    }
    expect((await call.session()).history).toMatchObject([
      { text: 'hello one', source: 'provider' },
      { text: 'hello undefined', source: 'provider' },
    ]);
  });

  it('about a shutdown end the attempt, but keep an earlier reason', async () => {
    const h = await build(tavus);
    const call = await h.call();
    const event = {
      conversation_id: 'c1',
      event_type: 'system.shutdown',
      properties: { shutdown_reason: 'max_call_duration' },
    };
    await webhook(h, event);
    const [attempt] = (await call.session()).attempts;
    expect(attempt).toMatchObject({
      endedAt: h.clock.now,
      stopState: 'confirmed',
      endReason: 'max_call_duration',
    });
    await webhook(h, { ...event, timestamp: 'later', properties: null });
    expect(attempt?.endReason).toBe('max_call_duration');
  });

  it('answer 503 when handling them takes too long, and finish later', async () => {
    const h = await build(tavus);
    const call = await h.call();
    const gate = new Gate();
    const append = h.server.store.appendTurn.bind(h.server.store);
    vi.spyOn(h.server.store, 'appendTurn').mockImplementation(async (id, turn) => {
      await gate.opened;
      await append(id, turn);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const event = transcriptEvent([['user', 'slow']]);
    const first = webhook(h, event);
    await vi.waitFor(() => {
      expect(vi.getTimerCount()).toBeGreaterThan(0);
    });
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    expect((await first).status).toBe(503);
    gate.open();
    await h.idle();
    expect((await webhook(h, event)).status).toBe(200);
    expect(await call.history()).toHaveLength(1);
  });

  it('are remembered up to a limit', async () => {
    const h = await build(tavus);
    const { seen } = h.server.calls.core.state.webhooks;
    for (let i = 0; i < 10_000; i += 1) seen.add(String(i));
    await webhook(h, { conversation_id: 'c', event_type: 'noop', timestamp: 'new' });
    expect(seen.size).toBe(10_000);
    expect(seen.has('0')).toBe(false);
  });
});

describe('request bodies for the providers', () => {
  const persona = coach();

  it('hold the marker and never the prompt', () => {
    const session = newSession({ id: SID, persona, provider: 'anam' });
    const body = new AnamAdapter({ apiKey: 'k', llmId: 'llm' }).tokenBody(session, persona);
    expect(body.personaConfig).toMatchObject({
      llmId: 'llm',
      initialMessage: 'Hello.',
      skipGreeting: false,
      voiceDetectionOptions: { endOfSpeechSensitivity: 0.5, silenceBeforeSessionEndSeconds: 180 },
    });
    expect((body.personaConfig as Data).systemPrompt).toContain(`[[psdk:${SID}]]`);
    expect(JSON.stringify(body)).not.toContain(persona.prompt);
  });

  it('let Tavus call back with the secret', () => {
    const adapter = new TavusAdapter({
      apiKey: 'k',
      brainSecret: 'secret',
      callbackSecret: 'callback',
      publicBaseUrl: 'https://host/',
    });
    const session = newSession({ id: SID, persona, provider: 'tavus' });
    expect(adapter.conversationBody(session, persona, 'pal')).toMatchObject({
      callback_url: 'https://host/persona/webhooks/tavus',
      callback_secret: 'callback',
      custom_greeting: 'Hello.',
    });
    const config = persona.providers.tavus;
    expect(config && adapter.palBody(config, 'coach')).toMatchObject({
      pal_name: 'coach',
      layers: {
        llm: {
          speculative_inference: false,
          base_url: 'https://host/persona/brain/v1',
          api_key: 'secret',
        },
        perception: { perception_model: 'off' },
      },
    });
  });
});

it('works below any prefix', async () => {
  for (const [prefix, path] of [
    ['', '/health'],
    ['/api/persona/', '/api/persona/health'],
  ]) {
    const { server }: { server: PersonaServer } = await build({ prefix });
    const answer = await server.fetch(new Request(`http://test${path ?? ''}`));
    expect(await answer.json()).toEqual({ ok: true });
  }
});
