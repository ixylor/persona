/** Startup and offline behaviour of the example. Needs a built `@ixylor/persona-server`. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BrainContext, loadPersonas, type PersonaServerOptions } from '@ixylor/persona-server';
import { FakeLLM, pttTextHash } from '@ixylor/persona-server/testing';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createApp, PERSONAS, RateLimit } from '../app';
import { demoBrain, getBrain } from '../brains';

type Data = Record<string, unknown>;
const FAKE = { 'x-demo-expected-mode': 'fake' };
const REAL = {
  PERSONA_MODE: 'real',
  ANAM_API_KEY: 'test-value',
  TAVUS_API_KEY: 'test-value',
  TAVUS_PAL_ID: 'pal_from_env',
  ANAM_LLM_ID: 'test-value',
  PERSONA_BRAIN_SECRET: 'test-value',
  PERSONA_TAVUS_CALLBACK_SECRET: 'test-value',
  PERSONA_PUBLIC_BASE_URL: 'https://example.invalid',
  PERSONA_DEMO_ACCESS_KEY: 'open-sesame',
};

/** Run the example on a free port until the test ends. */
async function run(
  env: Record<string, string> = {},
  overrides: PersonaServerOptions = {},
): Promise<{
  post: (path: string, json?: unknown, headers?: Record<string, string>) => Promise<Response>;
  get: (path: string, headers?: Record<string, string>) => Promise<Response>;
}> {
  const { app, server } = createApp({ PERSONA_MODE: 'fake', ...env }, overrides);
  await server.start();
  const http = createServer(app);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  onTestFinished(async () => {
    await server.stop();
    http.closeAllConnections();
    http.close();
  });
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    get: (path, headers = {}) => fetch(url + path, { headers }),
    post: (path, json, headers = {}) =>
      fetch(url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: json === undefined ? null : JSON.stringify(json),
      }),
  };
}
const bodyOf = async (answer: Promise<Response>): Promise<Data> =>
  (await (await answer).json()) as Data;

/** Start the demo persona and return its routes. */
async function start(
  { post }: Awaited<ReturnType<typeof run>>,
  more: Data = {},
  headers: Record<string, string> = {},
): Promise<{
  grant: Data;
  call: (route: string, json?: unknown) => Promise<Response>;
  respond: (text: string, headers?: Record<string, string>) => Promise<Response>;
}> {
  const started = await post(
    '/persona/sessions',
    { persona: 'demo', ...more },
    { ...FAKE, ...headers },
  );
  expect(started.status).toBe(200);
  const grant = (await started.json()) as Data;
  const id = String(grant.session_id);
  const token = { authorization: `Bearer ${String(grant.client_token)}` };
  return {
    grant,
    call: (route, json) => post(`/persona/sessions/${id}/${route}`, json, token),
    respond: (text, extra) => post(`/persona-example/fake-provider/${id}/respond`, { text }, extra),
  };
}

describe('fake mode', () => {
  it('starts and ends a call', async () => {
    const example = await run();
    const { grant, call } = await start(example);
    expect((await call('end')).status).toBe(200);
    const headers = { authorization: `Bearer ${String(grant.client_token)}` };
    const state = example.get(`/persona/sessions/${String(grant.session_id)}`, headers);
    expect((await bodyOf(state)).status).toBe('ended');
  });

  it('can switch back after a failover', async () => {
    const { call } = await start(await run());
    const failed = { from_provider: 'anam', reason: 'simulated_failure' };
    expect((await call('failover', failed)).status).toBe(200);
    const manual = call('failover', { from_provider: 'tavus', reason: 'manual' });
    expect((await bodyOf(manual)).provider).toBe('anam');
  });

  it('answers only a committed turn in push to talk', async () => {
    const { call, respond } = await start(await run(), { input_mode: 'push_to_talk' });
    expect(await bodyOf(respond('hello'))).toEqual({ text: '' });
    await call('turn', { action: 'commit', turn_id: 't1', text_sha256: pttTextHash('hello') });
    expect((await bodyOf(respond('hello'))).text).toMatch(/^You said: "hello"\./);
  });

  it('answers for the live provider after a switch', async () => {
    const { call, respond } = await start(await run());
    await call('failover', { from_provider: 'anam', reason: 'manual' });
    expect((await bodyOf(respond('hello'))).text).toMatch(/^You said: "hello"\./);
  });

  it('starts five calls a minute per address', async () => {
    const example = await run();
    for (let i = 0; i < 5; i += 1) await (await start(example)).call('end');
    const refused = await example.post('/persona/sessions', { persona: 'demo' }, FAKE);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ detail: { error: 'rate_limited' } });
  });

  it('never uses paid models without being asked to', async () => {
    const env = { PERSONA_BRAIN_ORDER: 'anthropic', ANTHROPIC_API_KEY: 'fixture' };
    const { respond } = await start(await run(env));
    expect((await bodyOf(respond('hi'))).text).toMatch(/^You said: "hi"\./);
  });

  it('protects paid models with the access key', async () => {
    const model = new FakeLLM([['configured response']]);
    const example = await run(
      {
        PERSONA_BRAIN_ORDER: 'anthropic',
        ANTHROPIC_API_KEY: 'fixture',
        PERSONA_FAKE_PAID_LLM: '1',
        PERSONA_DEMO_ACCESS_KEY: 'test-access',
      },
      { brains: { anthropic: model } },
    );
    const access = { 'x-demo-access-key': 'test-access' };
    const denied = await example.post('/persona/sessions', { persona: 'demo' }, FAKE);
    expect(denied.status).toBe(401);
    const { respond } = await start(example, {}, access);
    expect((await respond('hello')).status).toBe(401);
    const guessed = { authorization: 'Bearer fake-brain-secret' };
    expect((await example.post('/persona/brain/chat/completions', {}, guessed)).status).toBe(401);
    expect(await bodyOf(respond('hello', access))).toEqual({ text: 'configured response' });
    expect(model.closed).toEqual([true]);
  });

  it.each([
    ['/persona-example/fake-provider/ps_1/respond', { text: 'private'.repeat(2000) }, 422],
    ['/persona-example/fake-provider/ps_1/respond', { text: 'private'.repeat(15_000) }, 413],
    ['/persona-example/fake-provider/ps_1/respond', { text: 'hello' }, 404],
    ['/persona/sessions', { input_mode: 'private'.repeat(15_000) }, 413],
  ])('never repeats bad input: %s (%#)', async (path, json, status) => {
    const answer = await (await run()).post(path, json, FAKE);
    const text = await answer.text();
    expect(answer.status).toBe(status);
    expect(text.length).toBeLessThan(512);
    expect(text).not.toContain('private');
  });

  it('tells the page its mode, also from another origin', async () => {
    const example = await run();
    const config = await example.get('/persona-example/config', {
      origin: 'http://localhost:3000',
    });
    expect(await config.json()).toEqual({ mode: 'fake', access_key_required: false });
    expect(config.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    const other = await example.get('/persona-example/config', { origin: 'https://other.test' });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('real mode', () => {
  it('is the default and lists what is missing', () => {
    expect(() => createApp({})).toThrow(
      /ANAM_API_KEY.*TAVUS_API_KEY.*TAVUS_PAL_ID.*PERSONA_DEMO_ACCESS_KEY/,
    );
    expect(() => createApp({ PERSONA_MODE: 'other' })).toThrow(/fake or real/);
    expect(() => createApp({ PERSONA_MODE: 'fake', PERSONA_FAKE_PAID_LLM: '1' })).toThrow(
      /PERSONA_BRAIN_ORDER/,
    );
  });

  it.each([
    {},
    { 'x-demo-expected-mode': 'real' },
    { 'x-demo-expected-mode': 'real', 'x-demo-access-key': 'wrong' },
    { 'x-demo-expected-mode': 'fake', 'x-demo-access-key': 'open-sesame' },
  ])('refuses a call without the key and the mode: %j', async (headers) => {
    const nothingRuns = (): Promise<Response> =>
      Promise.resolve(
        Response.json({ data: [], total_count: 0, meta: { next: null, lastPage: 1 } }),
      );
    const example = await run(REAL, { fetch: nothingRuns });
    const answer = await example.post(
      '/persona/sessions',
      { persona: 'demo' },
      headers as Record<string, string>,
    );
    expect(answer.status).toBe(401);
  });
});

describe('the parts', () => {
  it('stream the demo answer until it is cancelled', async () => {
    const [persona] = loadPersonas(PERSONAS);
    if (!persona) throw new Error('No persona');
    // A deployment brings its own PAL.
    expect(persona.providers.tavus?.palId).toBeNull();
    const stop = new AbortController();
    const context = new BrainContext({
      persona,
      sessionId: 'ps_test',
      messages: [{ role: 'user', content: 'banana' }],
      metadata: {},
      provider: 'anam',
      signal: stop.signal,
    });
    const words: string[] = [];
    for await (const word of demoBrain(context)) {
      words.push(word);
      if (words.length === 4) stop.abort();
    }
    expect(words.join('')).toContain('banana');
    expect(words).toHaveLength(4);
    expect(() => getBrain('other')).toThrow(/Unknown PERSONA_BRAIN/);
  });

  it('limit calls in a sliding window', () => {
    const limit = new RateLimit(2, 10);
    expect([limit.allow('a', 0), limit.allow('a', 1), limit.allow('a', 2)]).toEqual([
      true,
      true,
      false,
    ]);
    expect(limit.allow('b', 2)).toBe(true);
    expect(limit.allow('a', 11.5)).toBe(true);
  });
});
