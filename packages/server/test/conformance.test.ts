/** Counterpart of `tests/conformance`: what every provider, store and model has to do. */
import AnthropicSdk, { APIConnectionTimeoutError as ClaudeTimeout } from '@anthropic-ai/sdk';
import { AzureOpenAI, APIConnectionTimeoutError as AzureTimeout } from 'openai';
import { describe, expect, it, vi } from 'vitest';
import {
  AnthropicBrain,
  AzureOpenAIBrain,
  GoogleBrain,
  InMemoryStore,
  LLMError,
  type LLMAdapter,
  type LLMRequest,
  type Persona,
  type ProviderAdapter,
} from '../src/index';
import { optionalPackage } from '../src/brains/types';
import { TimeoutError } from '../src/async';
import { HttpNetworkError, HttpStatusError, ProviderResponse } from '../src/http';
import { newAttempt, newSession, transcriptTurn } from '../src/models';
import { AnamAdapter } from '../src/providers/anam';
import { TavusAdapter } from '../src/providers/tavus';
import { FakeLLM, FakeProviderAdapter } from '../src/testing';
import { ANAM_ID, build, coach, DetachedStore, type MockHttp } from './kit';
import { ANAM, ANAM_TOKEN, CONVERSATIONS, providers } from './live-kit';

const SID = `ps_${'a'.repeat(26)}`;

/** Each adapter with its mocked API. The fake one is part of the package, for applications. */
const ADAPTERS: [string, (http: MockHttp) => ProviderAdapter][] = [
  ['Anam', ({ fetch }) => new AnamAdapter({ apiKey: 'key', llmId: 'llm', fetch })],
  ['Tavus', ({ fetch }) => new TavusAdapter({ apiKey: 'key', defaultPalId: 'default', fetch })],
  ['the fake Tavus', () => new FakeProviderAdapter('tavus')],
  ['the fake Anam', () => new FakeProviderAdapter('anam')],
];

describe.each(ADAPTERS)('the adapter of %s', (name, create) => {
  const setUp = (): { http: MockHttp; adapter: ProviderAdapter; persona: Persona } => {
    const http = providers()
      .on('POST', `${ANAM}/sessions/${ANAM_ID}/stop`, {})
      .on('GET', `${ANAM}/sessions/${ANAM_ID}/transcript`, { status: 404 });
    const adapter = create(http);
    const persona = coach({
      failover: { order: [adapter.name] },
      providers: { tavus: { palId: null, tts: null, perception: 'off' } },
    });
    return { http, adapter, persona };
  };

  it('starts a call with a limited cost and gives what the browser needs', async () => {
    const { http, adapter, persona } = setUp();
    const session = newSession({ id: SID, persona, provider: adapter.name });
    const credentials = await adapter.start(session, persona);
    if (credentials.type === 'anam') expect(credentials.session_token).toBeTruthy();
    else {
      expect(credentials.conversation_id).toBeTruthy();
      expect(credentials.room_url).toMatch(/^https:/);
      expect(credentials.meeting_token).toBeTruthy();
    }
    if (name === 'Anam')
      expect(http.to('POST', ANAM_TOKEN)[0]?.body).toMatchObject({
        maxSessions: 1,
        personaConfig: {
          maxSessionLengthSeconds: 900,
          voiceDetectionOptions: { silenceBeforeSessionEndSeconds: 180 },
        },
      });
    if (name === 'Tavus')
      expect(http.to('POST', CONVERSATIONS)[0]?.body).toMatchObject({
        properties: { max_call_duration: 900, participant_absent_timeout: 60 },
      });
  });

  it('stops a call twice, also one that has ended', async () => {
    const { http, adapter } = setUp();
    http.on('POST', `${CONVERSATIONS}/c1/end`, { status: 404 });
    for (let i = 0; i < 2; i += 1) await adapter.stop(adapter.name === 'anam' ? ANAM_ID : 'c1');
  });

  it.each([
    [429, 'failover'],
    [503, 'failover'],
    [400, 'config'],
    [401, 'config'],
  ])('takes the status %i as %s', (status, expected) => {
    const response = new ProviderResponse('POST', 'https://x', status, new Headers(), '');
    const error = new HttpStatusError('failed', 'POST', 'https://x', response);
    expect(setUp().adapter.classifyError(error)).toBe(expected);
  });

  it('takes a network failure as a reason to try the next provider', () => {
    const { adapter } = setUp();
    for (const dispatched of [true, false])
      expect(adapter.classifyError(new HttpNetworkError('offline', dispatched))).toBe('failover');
    expect(adapter.classifyError(new RangeError('bug'))).toBe('fatal');
  });

  it('lists nothing when nothing runs', async () => {
    expect(await setUp().adapter.listActive()).toEqual([]);
  });

  it('works in a server: each start is stopped', async () => {
    const { http, adapter, persona } = setUp();
    const h = await build({ personas: [persona], adapters: { [adapter.name]: adapter } });
    const call = await h.call();
    const [attempt] = (await call.session()).attempts;
    if (name === 'Anam') {
      const key = attempt?.key ?? '';
      const systemPrompt = `[[psdk:${call.id}.${key}]]`;
      http.on('GET', `${ANAM}/sessions/${ANAM_ID}`, {
        json: { clientLabel: 'ixylor-persona', personaConfig: { systemPrompt } },
      });
      expect((await call.register()).status).toBe(200);
    }
    expect((await call.post('end')).body).toEqual({ ok: true, stop: 'confirmed' });
    expect((await call.session()).attempts[0]?.stopState).toBe('confirmed');
    if (adapter instanceof FakeProviderAdapter)
      expect([...adapter.stopped]).toEqual([...adapter.started.keys()]);
  });
});

it('the fake Anam can wait until the browser opens the call', async () => {
  const adapter = new FakeProviderAdapter('anam', { tokenOnly: true });
  const persona = coach();
  const session = newSession({
    id: SID,
    persona,
    provider: 'anam',
    attempts: [newAttempt('anam', new Date())],
  });
  const { type, ...credentials } = await adapter.start(session);
  expect([type, await adapter.listActive()]).toEqual(['anam', []]);
  const token = 'session_token' in credentials ? credentials.session_token : '';
  const id = adapter.openAnamSession(token);
  expect(id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const key = session.attempts[0]?.key;
  expect(await adapter.listActive()).toMatchObject([{ providerSessionId: id, attemptKey: key }]);
  expect(await adapter.ownedAttempt(id, SID)).toBe(key);
  expect(await adapter.ownedAttempt(id, 'other')).toBeNull();
  expect([await adapter.verifyOwner(id, SID), await adapter.verifyOwner(id, 'other')]).toEqual([
    true,
    false,
  ]);
  expect(() => adapter.openAnamSession(token)).toThrow(/Unknown session token/);
  expect(await adapter.fetchTranscript()).toBeNull();
});

describe.each([
  ['in memory', InMemoryStore],
  ['that copies', DetachedStore],
])('a store %s', (_, Store) => {
  const persona = coach();

  it('lists the calls that may cost money, and finds one by any attempt', async () => {
    const store = new Store();
    const pending = newSession({
      id: 'pending',
      persona,
      provider: 'tavus',
      status: 'ended',
      needsCleanup: true,
      attempts: [
        { ...newAttempt('anam', new Date()), providerSessionId: 'older', stopState: 'pending' },
        { ...newAttempt('tavus', new Date()), providerSessionId: 'last', stopState: 'confirmed' },
      ],
    });
    for (const session of [
      newSession({ id: 'starting', persona, provider: 'anam', status: 'starting' }),
      newSession({ id: 'active', persona, provider: 'anam' }),
      pending,
      newSession({ id: 'settled', persona, provider: 'anam', status: 'ended' }),
    ])
      await store.create(session);
    expect((await store.listActive()).map(({ id }) => id)).toEqual([
      'starting',
      'active',
      'pending',
    ]);
    expect((await store.findByProviderSession('older'))?.id).toBe('pending');
    expect(await store.findByProviderSession('unknown')).toBeNull();
  });

  it('keeps turns that an older copy does not have', async () => {
    const store = new Store();
    await store.create(newSession({ id: 's', persona, provider: 'anam' }));
    const stale = structuredClone(await store.get('s'));
    if (!stale) throw new Error('missing');
    const turn = transcriptTurn({ role: 'user', text: 'hello', provider: 'anam', source: 'brain' });
    await store.appendTurn('s', turn);
    stale.metadata.changed = true;
    await store.update(stale);
    expect(await store.get('s')).toMatchObject({ history: [turn], metadata: { changed: true } });
    await expect(store.appendTurn('unknown', turn)).rejects.toThrow(/Unknown session/);
  });
});

describe('every model', () => {
  const request = (signal = new AbortController().signal): LLMRequest => ({
    system: 'private prompt',
    messages: [{ role: 'user', content: 'Hi' }],
    sessionId: 's',
    generationId: 'g',
    signal,
  });
  const textEvent = {
    azure: { choices: [{ index: 0, delta: { content: 'one' }, finish_reason: null }] },
    claude: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'one' } },
  };

  type Model = [string, (answer: typeof fetch) => LLMAdapter];
  const models: Model[] = [
    [
      'azure',
      (fetch) =>
        new AzureOpenAIBrain({
          endpoint: 'https://a.test',
          deployment: 'd',
          apiVersion: 'v',
          client: new AzureOpenAI({
            endpoint: 'https://a.test',
            apiVersion: 'v',
            apiKey: 'k',
            maxRetries: 0,
            fetch,
          }),
        }),
    ],
    [
      'claude',
      (fetch) =>
        new AnthropicBrain({ client: new AnthropicSdk({ apiKey: 'k', maxRetries: 0, fetch }) }),
    ],
  ];

  it.each(models)('%s lets go of its request when the reader leaves', async (name, create) => {
    let isCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const event = name === 'azure' ? textEvent.azure : textEvent.claude;
        const kind = name === 'azure' ? '' : 'event: content_block_delta\n';
        controller.enqueue(Buffer.from(`${kind}data: ${JSON.stringify(event)}\n\n`));
      },
      cancel() {
        isCancelled = true;
      },
    });
    const headers = { 'content-type': 'text/event-stream' };
    const model = create(async (_, init) => {
      init?.signal?.addEventListener('abort', () => {
        isCancelled = true;
      });
      return new Response(body, { headers });
    });
    for await (const event of model.stream(request())) {
      expect(event).toEqual({ type: 'text', text: 'one' });
      break;
    }
    await vi.waitFor(() => {
      expect(isCancelled).toBe(true);
    });
  });

  it.each(models)('%s fails without telling what was asked', async (_, create) => {
    const offline = create(() => Promise.reject(new TypeError('fetch failed: private prompt')));
    const error: unknown = await Array.fromAsync(offline.stream(request())).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(LLMError);
    expect(error).toMatchObject({ kind: 'error', status: null });
    expect(String(error)).not.toContain('private');
    expect((error as LLMError).cause).toBeDefined();
  });

  it.each([
    ['Azure', new AzureTimeout()],
    ['Claude', new ClaudeTimeout()],
    ['Gemini', new TimeoutError('slow')],
  ])('knows a time limit of %s', async (_, reason) => {
    const failing = { generateContentStream: () => Promise.reject(reason) };
    const model = new GoogleBrain({ model: 'm', client: { models: failing } as never });
    await expect(Array.fromAsync(model.stream(request()))).rejects.toMatchObject({
      kind: 'timeout',
    });
  });

  it('explains which package it needs, and tries again later', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('not found')).mockResolvedValue('loaded');
    const sdk = optionalPackage('openai', load);
    await expect(sdk()).rejects.toThrow('This model needs the package openai: npm install openai');
    expect([await sdk(), await sdk()]).toEqual(['loaded', 'loaded']);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('may be the scripted one of the package', async () => {
    const wait = Promise.resolve();
    const model = new FakeLLM([['one', '', wait, 'two', { finish: 'length' }], [new Error('x')]]);
    const events = await Array.fromAsync(model.stream(request()));
    expect(events).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two' },
      { type: 'finished', reason: 'length' },
    ]);
    await expect(Array.fromAsync(model.stream(request()))).rejects.toThrow('x');
    const gone = new AbortController();
    const third = model.stream(request(gone.signal));
    gone.abort();
    await expect(third.next()).rejects.toThrow('x');
    expect(model.closed).toEqual([true, true, true]);
    expect(model.requests).toHaveLength(3);
  });
});
