/** Counterpart of `test_brain_failures.py` and `test_brain_server.py`. */
import { describe, expect, it } from 'vitest';
import { InMemoryStore, PersonaServer, type BrainContext } from '../src/index';
import { brainsFromEnv } from '../src/brains/registry';
import { FallbackBrain } from '../src/brains/fallback';
import { FakeLLM } from '../src/testing';
import {
  build,
  coach,
  errorOf,
  FIXTURES,
  Gate,
  Provider,
  recordingBrain,
  spoken,
  until,
  type Data,
} from './kit';

const never = new Promise<never>(() => undefined);

describe('unusable requests', () => {
  it.each(['{}', '[]', '{broken', '', '\ufeff{}'])('answers 400 to the body %j', async (body) => {
    const h = await build();
    const answer = await h.send('POST', '/brain/chat/completions', { body, token: 'brain-secret' });
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ error: 'invalid_request' });
  });

  it('answers 400 without a user turn', async () => {
    const h = await build();
    const call = await h.call();
    const body = await call.brainBody('');
    const [system] = body.messages as Data[];
    const answer = await h.brain({ ...body, messages: [system] });
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ error: 'missing_user_turn' });
  });

  it('answers 404 without a marker, as JSON or as a stream', async () => {
    const h = await build();
    const messages = [{ role: 'user', content: 'hi' }];
    const plain = await h.brain({ messages });
    expect([plain.status, plain.body]).toEqual([404, { error: 'session_not_found' }]);
    const stream = await h.brain({ messages, stream: true });
    expect(stream.status).toBe(404);
    expect(stream.text).toContain('session_not_found');
    expect(stream.text.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('answers 404 when the session disappears while its turn is stored', async () => {
    class Disappearing extends InMemoryStore {
      isGone = false;
      override async appendTurn(...args: Parameters<InMemoryStore['appendTurn']>): Promise<void> {
        await super.appendTurn(...args);
        this.isGone = true;
      }
      override async get(id: string): ReturnType<InMemoryStore['get']> {
        return this.isGone ? null : super.get(id);
      }
    }
    const store = new Disappearing();
    const h = await build({ store });
    const call = await h.call();
    expect((await call.ask('hi')).status).toBe(404);
    store.isGone = false;
  });

  it('refuses a wrong secret before it reads the body', async () => {
    const h = await build();
    for (const token of [null, 'wrong'])
      expect((await h.brain({ broken: true }, token)).status).toBe(401);
  });
});

describe('a reply and its request', () => {
  it('never asks the brain when the provider is gone already', async () => {
    const { seen, brain } = recordingBrain('unused');
    const call = await (await build({ brain })).call();
    const reply = await call.open('hi');
    expect(await reply.next()).toContain('"role":"assistant"');
    reply.leave();
    expect(await reply.rest()).toBe('');
    expect(seen).toEqual([]);
    expect(await call.history()).toEqual([{ role: 'user', text: 'hi', interrupted: false }]);
  });

  it('ends cleanly when the brain yields something else than text', async () => {
    async function* brain(): AsyncGenerator<string> {
      yield 42 as unknown as string;
    }
    const h = await build({ brain });
    const answer = await (await h.call()).ask('hi');
    expect(answer.text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(h.logs.first('brain.error').fields.error_class).toBe('TypeError');
    expect(await h.eventNames()).toContain('error');
  });

  it('ends cleanly when the brain function throws at once', async () => {
    const h = await build({
      brain: () => {
        throw new RangeError('private');
      },
    });
    const answer = await (await h.call()).ask('hi');
    expect(answer.text).toContain('[DONE]');
    expect(h.logs.first('brain.error').fields.error_class).toBe('RangeError');
    expect(h.logs.text).not.toContain('private');
  });

  it('stops the brain when the provider closes the stream', async () => {
    let ctx: BrainContext | undefined;
    async function* brain(context: BrainContext): AsyncGenerator<string> {
      ctx = context;
      yield 'part';
      await never;
    }
    const call = await (await build({ brain })).call();
    const reply = await call.open('hi');
    await reply.next();
    expect(await reply.next()).toContain('part');
    const waiting = reply.next();
    await until(() => ctx);
    reply.leave();
    await waiting;
    await until(() => ctx?.cancelled);
    await until(async () => (await call.history()).length === 2);
    expect((await call.history()).at(-1)).toMatchObject({ text: 'part', interrupted: true });
  });

  it('reports the turns of both sides to the application', async () => {
    const h = await build();
    await (await h.call()).ask('hi');
    await h.idle();
    expect(h.turns.map(({ role, text }) => [role, text])).toEqual([
      ['user', 'hi'],
      ['assistant', 'ok'],
    ]);
  });

  it('answers a request that does not stream', async () => {
    const { brain } = recordingBrain('Hello', ' world');
    const call = await (await build({ brain })).call();
    const answer = await call.ask('hi', { stream: false });
    expect(answer.body).toMatchObject({
      object: 'chat.completion',
      model: 'm',
      choices: [{ message: { role: 'assistant', content: 'Hello world' }, finish_reason: 'stop' }],
    });
  });
});

describe('context of a reply', () => {
  const raw =
    '<user_appearance>hidden</user_appearance>Hi<camera_timeline>one\ntwo</camera_timeline>';

  it.each([
    ['tavus', true],
    ['tavus', false],
    ['anam', true],
  ] as const)('carries perception from %s when enabled: %s', async (provider, isEnabled) => {
    const { seen, brain } = recordingBrain('reply');
    const h = await build({
      brain,
      order: [provider],
      persona: { input: { perceptionToBrain: isEnabled } },
    });
    const call = await h.call();
    await call.ask(raw);
    await call.ask(raw);
    await call.ask('next');
    const [first, second] = seen;
    expect(seen).toHaveLength(2);
    expect(first?.generationId).toMatch(/^[0-9a-f]{12}4[0-9a-f]{19}$/);
    expect(first?.generationId).not.toBe(second?.generationId);
    expect(first).toMatchObject({ attempt: 1, auth: null });
    expect(first?.remainingFirstTokenSeconds()).toBeNull();
    expect(first?.perception).toEqual(
      isEnabled && provider === 'tavus'
        ? [
            { kind: 'user_appearance', content: 'hidden' },
            { kind: 'camera_timeline', content: 'one\ntwo' },
          ]
        : null,
    );
    if (provider === 'anam') return;
    expect(first?.messages.at(-1)?.content).toBe('Hi');
    expect(JSON.stringify(await call.history()) + h.logs.text).not.toContain('hidden');
  });

  it('is shared by repeated requests for one reply', async () => {
    const gate = new Gate();
    const ids: string[] = [];
    async function* brain(ctx: BrainContext): AsyncGenerator<string> {
      ids.push(ctx.generationId);
      await gate.opened;
      yield 'shared';
    }
    const h = await build({ brain, order: ['tavus'] });
    const call = await h.call();
    const first = call.ask('Hi');
    await until(() => ids.length);
    const retry = call.ask('Hi');
    await until(() => h.logs.has('brain.turn.retry_joined'));
    gate.open();
    expect((await Promise.all([first, retry])).map(spoken)).toEqual(['shared', 'shared']);
    expect(ids).toEqual([h.logs.first('brain.turn.retry_joined').fields.generation_id]);
  });

  it('is cancelled before the call ends', async () => {
    const seen: boolean[] = [];
    let isStarted = false;
    async function* brain(ctx: BrainContext): AsyncGenerator<string> {
      isStarted = true;
      await new Promise((resolve) => {
        ctx.signal.addEventListener('abort', resolve);
      });
      seen.push(ctx.cancelled);
    }
    const h = await build({ brain, order: ['tavus'] });
    const call = await h.call();
    const asked = call.ask('Hi');
    await until(() => isStarted);
    await call.post('end');
    await asked;
    expect(seen).toEqual([true]);
    expect(h.tavus.stopped).toEqual(['c1']);
  });
});

describe('time limits of a reply', () => {
  it.each(['first_token', 'idle'] as const)(
    'ends a brain that misses the %s limit',
    async (phase) => {
      const remaining: (number | null)[] = [];
      let signal: AbortSignal | undefined;
      async function* brain(ctx: BrainContext): AsyncGenerator<string> {
        signal = ctx.signal;
        remaining.push(ctx.remainingFirstTokenSeconds());
        yield phase === 'first_token' ? '' : 'start';
        await never;
      }
      const h = await build({
        brain,
        order: ['tavus'],
        brainFirstTokenTimeoutSeconds: 0.04,
        brainIdleTimeoutSeconds: 0.04,
        brainKeepaliveSeconds: 0.005,
      });
      const call = await h.call();
      const answer = await call.ask('Hi');
      expect(remaining[0]).toBeGreaterThan(0);
      expect(remaining[0]).toBeLessThanOrEqual(0.04);
      expect(answer.text).toContain(': keepalive');
      expect(answer.text).toContain('[DONE]');
      expect(h.logs.first('brain.error').fields).toMatchObject({
        error_class: 'TimeoutError',
        reason: phase,
      });
      expect(signal?.aborted).toBe(true);
      if (phase === 'idle') expect((await call.history()).at(-1)?.interrupted).toBe(true);
    },
  );

  it('does not count the time a slow listener needs', async () => {
    const { brain } = recordingBrain('one ', 'two');
    const h = await build({ brain, brainIdleTimeoutSeconds: 0.02 });
    const call = await h.call();
    const reply = await call.open('hi');
    let text = '';
    for (let piece = await reply.next(); piece !== null; piece = await reply.next()) {
      text += piece;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(text).toContain('two');
    expect(h.logs.has('brain.error')).toBe(false);
  });
});

describe('models of a persona', () => {
  it('uses the order and the final line of the persona', async () => {
    const a = new FakeLLM([['unused']]);
    const b = new FakeLLM([[]]);
    const h = await build({
      persona: { brain: { order: ['b'], exhaustedLine: 'persona line' } },
      brains: { a, b },
      brainOrder: ['a'],
    });
    const call = await h.call();
    const answer = await call.ask('Hi');
    expect([a.requests.length, b.requests.length]).toEqual([0, 1]);
    expect(spoken(answer)).toBe('persona line');
    expect(answer.text).toContain('[DONE]');
    expect((await call.history()).at(-1)?.interrupted).toBe(true);
    expect(h.logs.first('brain.error').fields.error_class).toBe('BrainExhaustedError');
  });

  it.each([[[]], [['a', 'a']], [['bad name']], [['a', 'b', 'c', 'd', 'e', 'f']], [['UPPER']]])(
    'rejects the order %j',
    (order) => {
      expect(() => coach({ brain: { order } })).toThrow(/brain\.order|List should have/);
    },
  );

  it.each([{}, { brains: { a: new FakeLLM() } }])(
    'rejects a model it does not have',
    async (options) => {
      const { server } = await build(options);
      expect(() => server.setPersona(coach({ brain: { order: ['missing'] } }))).toThrow(
        /coach.*missing/,
      );
    },
  );
});

describe('brain options', () => {
  it.each([
    { brain: undefined },
    { brains: {} },
    { brain: recordingBrain().brain, brains: { a: new FakeLLM() } },
    { brainIdleTimeoutSeconds: 0 },
    { brainFirstTokenTimeoutSeconds: -1 },
    { brainFirstTokenTimeoutSeconds: NaN },
    { brainMode: 'other' as 'sdk' },
  ])('rejects %j', async (options) => {
    await expect(build(options as Parameters<typeof build>[0])).rejects.toThrow(/brain/);
  });

  const settings = {
    PERSONA_PUBLIC_BASE_URL: 'https://host',
    PERSONA_BRAIN_SECRET: 'secret',
  };
  const fromEnv = (env: Data, options: Data = {}): PersonaServer =>
    PersonaServer.fromEnv(
      {
        personas: FIXTURES,
        adapters: { anam: new Provider('anam'), tavus: new Provider('tavus') },
        ...options,
      },
      { ...settings, ...env } as Record<string, string>,
    );
  const chainOf = (server: PersonaServer): FallbackBrain =>
    (server as unknown as { brain: FallbackBrain }).brain;
  const limitsOf = (server: PersonaServer): Data =>
    (server as unknown as { brainTimeouts: Data }).brainTimeouts;

  it('come from the environment unless they are given', () => {
    const brains = Object.fromEntries(
      ['my', 'google', 'azure', 'anthropic', 'other'].map((name) => [name, new FakeLLM()]),
    );
    const env = {
      PERSONA_BRAIN_ORDER: ' my , azure ',
      PERSONA_BRAIN_EXHAUSTED_LINE: '',
      PERSONA_BRAIN_IDLE_TIMEOUT_SECONDS: '2',
      PERSONA_BRAIN_FIRST_TOKEN_TIMEOUT_SECONDS: '4',
    };
    const listed = fromEnv(env, { brains });
    expect(chainOf(listed).order).toEqual(['my', 'azure']);
    expect(chainOf(listed).exhaustedLine).toBe('');
    expect(limitsOf(listed)).toMatchObject({ idleTimeoutMs: 2000, firstTokenTimeoutMs: 4000 });
    const given = fromEnv(env, {
      brains,
      brainOrder: ['other'],
      brainOptions: { exhaustedLine: 'custom' },
      brainIdleTimeoutSeconds: null,
    });
    expect(chainOf(given).order).toEqual(['other']);
    expect(chainOf(given).exhaustedLine).toBe('custom');
    expect(limitsOf(given).idleTimeoutMs).toBeNull();
    expect(chainOf(fromEnv(env, { brain: chainOf(listed) }))).toBe(chainOf(listed));
    expect(() => fromEnv({ PERSONA_BRAIN_ORDER: 'bad,,' })).toThrow(/empty entry/);
    expect(() => fromEnv({ PERSONA_BRAIN_IDLE_TIMEOUT_SECONDS: 'soon' }, { brains })).toThrow(
      /PERSONA_BRAIN_IDLE_TIMEOUT_SECONDS/,
    );
  });

  it('put built-in models first when no order is given', async () => {
    const brains = Object.fromEntries(
      ['my', 'google', 'azure', 'anthropic', 'other'].map((name) => [name, new FakeLLM()]),
    );
    const { server } = await build({ brains });
    expect(chainOf(server).order).toEqual(['azure', 'anthropic', 'google', 'my', 'other']);
  });

  it('name the key a listed model needs', () => {
    expect(() => fromEnv({ PERSONA_BRAIN_ORDER: 'anthropic' })).toThrow(/ANTHROPIC_API_KEY/);
    const server = fromEnv({ PERSONA_BRAIN_ORDER: 'anthropic', ANTHROPIC_API_KEY: 'key' });
    expect(chainOf(server).order).toEqual(['anthropic']);
  });

  it.each(['missing', 'azure,azure', ''])('reject PERSONA_BRAIN_ORDER=%j', (order) => {
    expect(() => fromEnv({ PERSONA_BRAIN_ORDER: order })).toThrow(/brain/i);
  });
});

describe('models from the environment', () => {
  const env: Record<string, string> = {
    AZURE_OPENAI_ENDPOINT: 'https://azure',
    AZURE_OPENAI_DEPLOYMENT: 'value',
    AZURE_OPENAI_API_VERSION: 'value',
    AZURE_OPENAI_API_KEY: 'value',
    ANTHROPIC_API_KEY: 'key',
    PERSONA_ANTHROPIC_MODEL: 'model',
    PERSONA_ANTHROPIC_EFFORT: 'max',
    PERSONA_GOOGLE_MODEL: 'gemini',
  };
  const optionsOf = (llm: unknown): Data => (llm as { options: Data }).options;

  it('are made for every key that is set', () => {
    expect(Object.keys(brainsFromEnv(env))).toEqual(['azure', 'anthropic']);
    expect(Object.keys(brainsFromEnv({ ...env, ANTHROPIC_API_KEY: ' ' }))).toEqual(['azure']);
    expect(optionsOf(brainsFromEnv(env).anthropic)).toMatchObject({
      model: 'model',
      effort: 'max',
    });
    for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
      const { google } = brainsFromEnv({ ...env, [key]: 'key' });
      expect(optionsOf(google)).toEqual({ model: 'gemini', apiKey: 'key' });
    }
  });

  it('use Vertex AI when it is configured', () => {
    const vertex = {
      ...env,
      GEMINI_API_KEY: 'key',
      GOOGLE_GENAI_USE_VERTEXAI: 'TRUE',
      GOOGLE_CLOUD_PROJECT: 'p',
      GOOGLE_CLOUD_LOCATION: 'l',
    };
    expect(optionsOf(brainsFromEnv(vertex).google)).toEqual({
      model: 'gemini',
      vertexai: true,
      project: 'p',
      location: 'l',
    });
    // With a key it falls back to the Gemini API when a Vertex setting is missing.
    const { google } = brainsFromEnv({ ...vertex, GOOGLE_CLOUD_PROJECT: '' });
    expect(optionsOf(google)).toEqual({ model: 'gemini', apiKey: 'key' });
  });

  it('refuse an unknown effort', () => {
    expect(() => brainsFromEnv({ ...env, PERSONA_ANTHROPIC_EFFORT: 'invalid' })).toThrow(/EFFORT/);
  });
});

it('answers on every address a provider may build', async () => {
  const h = await build();
  const call = await h.call();
  for (const [index, path] of ['v1/', '', 'v1/v1/'].entries()) {
    const answer = await h.post(
      `/brain/${path}chat/completions`,
      await call.brainBody(`turn ${index}`),
      'brain-secret',
    );
    expect(spoken(answer)).toBe('ok');
  }
  expect(errorOf(await h.post('/brain/v1/v1/v1/chat/completions', {}, 'brain-secret'))).toBe(
    undefined,
  );
});
