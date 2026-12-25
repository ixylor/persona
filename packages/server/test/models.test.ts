/** The built-in models, with the real client packages and a scripted `fetch`. */
import AnthropicSdk from '@anthropic-ai/sdk';
import type { GenerateContentResponse } from '@google/genai';
import { AzureOpenAI } from 'openai';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  AnthropicBrain,
  AzureOpenAIBrain,
  brainsFromEnv,
  GoogleBrain,
  LLMError,
  type LLMAdapter,
  type LLMEvent,
  type LLMRequest,
} from '../src/index';
import type { Data } from './kit';

const request = (changes: Partial<LLMRequest> = {}): LLMRequest => ({
  sessionId: 'ps_1',
  generationId: 'g1',
  system: 'Be kind.',
  messages: [
    { role: 'user', content: 'One' },
    { role: 'user', content: 'Two' },
    { role: 'assistant', content: 'Three' },
    { role: 'user', content: 'Four' },
  ],
  signal: new AbortController().signal,
  ...changes,
});
const TURNS = [
  { role: 'user', content: 'One\n\nTwo' },
  { role: 'assistant', content: 'Three' },
  { role: 'user', content: 'Four' },
];

async function collect(model: LLMAdapter, changes?: Partial<LLMRequest>): Promise<LLMEvent[]> {
  const events: LLMEvent[] = [];
  for await (const event of model.stream(request(changes))) events.push(event);
  return events;
}
const text = (words: string): LLMEvent => ({ type: 'text', text: words });
const end = (reason: string): LLMEvent => ({ type: 'finished', reason }) as LLMEvent;

/** A `fetch` that answers with server-sent events, or an error. */
function sse(events: (Data | string)[], status = 200): { fetch: typeof fetch; bodies: Data[] } {
  const bodies: Data[] = [];
  return {
    bodies,
    fetch: async (_, init) => {
      bodies.push(JSON.parse(init?.body as string) as Data);
      const lines = events.map((event) =>
        typeof event === 'string'
          ? `data: ${event}\n\n`
          : `${typeof event.type === 'string' ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`,
      );
      return status === 200
        ? new Response(lines.join(''), { headers: { 'content-type': 'text/event-stream' } })
        : new Response(JSON.stringify(events[0]), {
            status,
            headers: { 'content-type': 'application/json' },
          });
    },
  };
}

describe('Claude', () => {
  const claude = (http: ReturnType<typeof sse>, options = {}): AnthropicBrain =>
    new AnthropicBrain({
      client: new AnthropicSdk({ apiKey: 'k', maxRetries: 0, fetch: http.fetch }),
      ...options,
    });
  const delta = (value: Data): Data => ({ type: 'content_block_delta', index: 0, delta: value });
  const stopped = (reason: string): Data => ({
    type: 'message_delta',
    delta: { stop_reason: reason },
    usage: { output_tokens: 1 },
  });

  it('streams words only, for turns that alternate', async () => {
    const http = sse([
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      delta({ type: 'thinking_delta', thinking: 'secret' }),
      delta({ type: 'text_delta', text: 'Hello' }),
      delta({ type: 'text_delta', text: '' }),
      delta({ type: 'input_json_delta', partial_json: '{}' }),
      delta({ type: 'text_delta', text: ' you' }),
      stopped('end_turn'),
    ]);
    const model = claude(http, { model: 'claude-x', effort: 'low', maxTokens: 100 });
    expect(await collect(model)).toEqual([text('Hello'), text(' you'), end('stop')]);
    expect(http.bodies).toEqual([
      {
        model: 'claude-x',
        system: 'Be kind.',
        messages: TURNS,
        max_tokens: 100,
        stream: true,
        output_config: { effort: 'low' },
      },
    ]);
  });

  it.each([
    ['max_tokens', 'length'],
    ['refusal', 'refusal'],
    ['stop_sequence', 'stop'],
  ])('ends with %s as %s', async (reason, expected) => {
    expect(await collect(claude(sse([stopped(reason)])))).toEqual([end(expected)]);
  });

  it.each([400, 401, 429, 529])('fails with the status %i', async (status) => {
    const http = sse([{ type: 'error', error: { type: 'x', message: 'private' } }], status);
    await expect(collect(claude(http))).rejects.toMatchObject({ name: 'LLMError', status });
  });

  it('has defaults', async () => {
    const http = sse([stopped('end_turn')]);
    const model = claude(http);
    await collect(model);
    expect(model.name).toBe('anthropic');
    expect(http.bodies[0]).toMatchObject({ max_tokens: 4096, model: expect.any(String) as string });
    expect(http.bodies[0]).not.toHaveProperty('output_config');
  });
});

describe('Azure OpenAI', () => {
  const settings = { endpoint: 'https://azure.test', deployment: 'gpt', apiVersion: 'v' };
  const azure = (http: ReturnType<typeof sse>, options = {}): AzureOpenAIBrain =>
    new AzureOpenAIBrain({
      ...settings,
      client: new AzureOpenAI({
        endpoint: settings.endpoint,
        apiVersion: 'v',
        apiKey: 'k',
        maxRetries: 0,
        fetch: http.fetch,
      }),
      ...options,
    });
  const chunk = (delta: Data | undefined, ending: string | null = null): Data => ({
    choices: [{ index: 0, delta, finish_reason: ending }],
  });

  it('streams words, and passes over chunks without any', async () => {
    const http = sse([
      { choices: [], prompt_filter_results: [] },
      chunk({ role: 'assistant', content: '' }),
      chunk({ content: 'Hello' }),
      chunk(undefined),
      chunk({ content: null }),
      chunk({ content: ' you' }),
      chunk({}, 'stop'),
      '[DONE]',
    ]);
    const model = azure(http, { maxTokens: 50, temperature: 0.5 });
    expect(await collect(model)).toEqual([text('Hello'), text(' you'), end('stop')]);
    expect(http.bodies[0]).toEqual({
      model: 'gpt',
      stream: true,
      max_completion_tokens: 50,
      temperature: 0.5,
      messages: [{ role: 'system', content: 'Be kind.' }, ...request().messages],
    });
  });

  it.each([
    ['length', 'length'],
    ['content_filter', 'content_filter'],
    ['tool_calls', 'stop'],
  ])('ends with %s as %s', async (reason, expected) => {
    const http = sse([chunk({ content: 'x' }), chunk({}, reason), '[DONE]']);
    expect(await collect(azure(http))).toEqual([text('x'), end(expected)]);
  });

  it('treats a filtered prompt as an end, not as a failure', async () => {
    const http = sse([{ error: { code: 'content_filter', message: 'filtered' } }], 400);
    expect(await collect(azure(http))).toEqual([end('content_filter')]);
  });

  it.each([400, 404, 429, 500])('fails with the status %i', async (status) => {
    const http = sse([{ error: { code: 'other', message: 'private' } }], status);
    await expect(collect(azure(http))).rejects.toMatchObject({ name: 'LLMError', status });
  });

  it('needs exactly one way to sign in', async () => {
    const both = { apiKey: 'k', azureADTokenProvider: async () => 't' };
    expect(() => new AzureOpenAIBrain(settings)).toThrow(/exactly one/);
    expect(() => new AzureOpenAIBrain({ ...settings, ...both })).toThrow(/exactly one/);
  });

  it('does not mix its settings with those of the environment', async () => {
    vi.stubEnv('AZURE_OPENAI_API_KEY', 'other');
    vi.stubEnv('OPENAI_BASE_URL', 'https://other.test');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    await new AzureOpenAIBrain({ ...settings, azureADTokenProvider: async () => 't' }).ready();
    await new AzureOpenAIBrain({ ...settings, apiKey: 'k' }).ready();
  });
});

describe('Gemini', () => {
  const part = (parts: Data[] | undefined, ending?: string): Data => ({
    candidates: [{ content: { parts }, finishReason: ending }],
  });
  function gemini(
    chunks: Data[] | Error,
    options = {},
  ): { model: GoogleBrain; asked: ReturnType<typeof vi.fn> } {
    const asked = vi.fn(async () => {
      if (chunks instanceof Error) throw chunks;
      return (async function* () {
        yield* chunks as unknown as GenerateContentResponse[];
      })();
    });
    const client = { models: { generateContentStream: asked } } as never;
    return { asked, model: new GoogleBrain({ model: 'gemini-x', client, ...options }) };
  }

  it('streams words without thoughts', async () => {
    const { model, asked } = gemini(
      [
        part([{ text: 'thinking', thought: true }, { text: 'Hello' }]),
        {},
        part(undefined),
        part([{ text: '' }, { text: ' you' }], 'STOP'),
      ],
      { maxOutputTokens: 9 },
    );
    const { signal } = new AbortController();
    expect(await collect(model, { signal })).toEqual([text('Hello'), text(' you'), end('stop')]);
    expect(asked).toHaveBeenCalledExactlyOnceWith({
      model: 'gemini-x',
      contents: TURNS.map(({ role, content }) => ({
        role: role === 'assistant' ? 'model' : 'user',
        parts: [{ text: content }],
      })),
      config: { systemInstruction: 'Be kind.', abortSignal: signal, maxOutputTokens: 9 },
    });
  });

  it.each([
    ['SAFETY', 'content_filter'],
    ['RECITATION', 'content_filter'],
    ['PROHIBITED_CONTENT', 'content_filter'],
    ['MAX_TOKENS', 'length'],
    ['OTHER', 'stop'],
  ])('ends with %s as %s', async (reason, expected) => {
    const { model } = gemini([part([{ text: 'x' }], reason)]);
    expect(await collect(model)).toEqual([text('x'), end(expected)]);
  });

  it('ends when the prompt is blocked', async () => {
    const { model } = gemini([
      { promptFeedback: { blockReason: 'SAFETY' } },
      part([{ text: 'x' }]),
    ]);
    expect(await collect(model)).toEqual([end('content_filter')]);
  });

  it('fails with the status of the error', async () => {
    const { model } = gemini(Object.assign(new Error('private'), { status: 503 }));
    await expect(collect(model)).rejects.toMatchObject({ name: 'LLMError', status: 503 });
    await expect(collect(gemini(new Error('x')).model)).rejects.toBeInstanceOf(LLMError);
  });
});

describe('a conversation', () => {
  const contents = async (messages: LLMRequest['messages']): Promise<unknown> => {
    const http = sse([{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }]);
    const client = new AnthropicSdk({ apiKey: 'k', fetch: http.fetch });
    await collect(new AnthropicBrain({ client }), { messages });
    return http.bodies[0];
  };

  it('starts with the user for models that need it, and keeps the greeting', async () => {
    expect(
      await contents([
        { role: 'assistant', content: 'Welcome' },
        { role: 'user', content: 'Hi' },
      ]),
    ).toMatchObject({
      system: 'Be kind.\n\nYou opened the conversation by saying: Welcome',
      messages: [{ role: 'user', content: 'Hi' }],
    });
  });
});

describe('models from the environment', () => {
  const AZURE = {
    AZURE_OPENAI_ENDPOINT: 'https://azure.test',
    AZURE_OPENAI_DEPLOYMENT: 'gpt',
    AZURE_OPENAI_API_VERSION: 'v',
    AZURE_OPENAI_API_KEY: 'k',
  };
  const VERTEX = { GOOGLE_GENAI_USE_VERTEXAI: 'TRUE', PERSONA_GOOGLE_MODEL: 'm' };

  it.each([
    [{}, []],
    [{ ...AZURE, AZURE_OPENAI_API_KEY: ' ' }, []],
    [AZURE, ['azure']],
    [{ ANTHROPIC_API_KEY: 'k', PERSONA_ANTHROPIC_MODEL: 'c' }, ['anthropic']],
    [{ GEMINI_API_KEY: 'k' }, []],
    [{ GEMINI_API_KEY: 'k', PERSONA_GOOGLE_MODEL: 'm' }, ['google']],
    [{ GOOGLE_API_KEY: 'k', PERSONA_GOOGLE_MODEL: 'm' }, ['google']],
    [VERTEX, []],
    [{ ...VERTEX, GOOGLE_CLOUD_PROJECT: 'p', GOOGLE_CLOUD_LOCATION: 'l' }, ['google']],
    [{ ...VERTEX, GEMINI_API_KEY: 'k' }, ['google']],
    [
      { ...AZURE, ANTHROPIC_API_KEY: 'k', GOOGLE_API_KEY: 'k', PERSONA_GOOGLE_MODEL: 'm' },
      ['azure', 'anthropic', 'google'],
    ],
  ])('are those with all their variables: %j', async (env, names) => {
    const models = brainsFromEnv(env);
    expect(Object.keys(models)).toEqual(names);
    for (const model of Object.values(models)) await model.ready?.();
  });

  it('refuse an unknown effort', () => {
    const key = { ANTHROPIC_API_KEY: 'k' };
    expect(() => brainsFromEnv({ ...key, PERSONA_ANTHROPIC_EFFORT: 'huge' })).toThrow(/EFFORT/);
    expect(brainsFromEnv({ ...key, PERSONA_ANTHROPIC_EFFORT: 'low' })).toHaveProperty('anthropic');
  });
});
