/** Counterpart of `test_brain_fallback.py`. */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BrainContext,
  BrainExhaustedError,
  FallbackBrain,
  LLMError,
  type FallbackOptions,
  type LLMAdapter,
} from '../src/index';
import { jsonEntry } from '../src/logging';
import { FakeLLM, type ScriptStep } from '../src/testing';
import { coach, Gate, Logs, settle } from './kit';

const never = new Promise<never>(() => undefined);
const refusal = { finish: 'refusal' } as const;
const filtered = { finish: 'content_filter' } as const;

function context(sessionId = 's', more: Partial<BrainContext> = {}): BrainContext {
  return new BrainContext({
    persona: coach(),
    sessionId,
    messages: [{ role: 'user', content: 'private message' }],
    metadata: {},
    provider: 'anam',
    generationId: 'gen',
    ...more,
  });
}

/** What the chain says, and whether it gave up. */
async function answer(
  chain: FallbackBrain,
  ctx = context(),
): Promise<{ said: string[]; isExhausted: boolean }> {
  const said: string[] = [];
  try {
    for await (const piece of chain.respond(ctx)) said.push(piece);
  } catch (error) {
    expect(error).toBeInstanceOf(BrainExhaustedError);
    return { said, isExhausted: true };
  }
  return { said, isExhausted: false };
}

const words = async (chain: FallbackBrain, ctx?: BrainContext): Promise<string[]> => {
  const { said, isExhausted } = await answer(chain, ctx);
  expect(isExhausted).toBe(false);
  return said;
};

function chainOf(
  llms: Record<string, FakeLLM>,
  options: FallbackOptions = {},
): { chain: FallbackBrain; logs: Logs } {
  const logs = new Logs();
  const chain = new FallbackBrain(llms, Object.keys(llms), { logger: logs, ...options });
  return { chain, logs };
}

describe('before anything is spoken', () => {
  it.each([
    ['error', new LLMError('error', 503), false],
    ['timeout', new LLMError('timeout'), false],
    ['refusal', refusal, true],
    ['content_filter', filtered, true],
    ['empty', { finish: 'stop' } as const, false],
  ] as const)('moves on after "%s"', async (reason, failure, isSticky) => {
    const a = new FakeLLM([[reason === 'empty' ? ' ' : 'secret', failure], ['ok']]);
    const b = new FakeLLM([['backup']]);
    const { chain, logs } = chainOf({ a, b });
    expect(await words(chain)).toEqual(['backup']);
    expect([a.closed, b.closed]).toEqual([[true], [true]]);
    expect(b.requests[0]?.system).toBe('You are a calm coach.');
    expect(chain.activeLlm('s')).toBe('b');
    expect(chain.switchReason('s')).toBe(reason);
    const entries = logs.entries.map(
      ({ level, message, fields }) => JSON.parse(jsonEntry(level, message, fields)) as object,
    );
    expect(entries).toEqual([
      expect.objectContaining({ event: 'brain.llm.failed', released: false, kind: reason }),
      expect.objectContaining({
        event: 'brain.llm.switched',
        sticky: isSticky,
        generation_id: 'gen',
        from_llm: 'a',
        to_llm: 'b',
      }),
    ]);
    expect(JSON.stringify(entries)).not.toMatch(/secret|private message/);
    expect(await words(chain)).toEqual([isSticky ? 'backup' : 'ok']);
    expect(await words(chain, context('new'))).toEqual(['ok']);
  });

  it('moves on after an error of any kind and an unfinished stream', async () => {
    const broken: LLMAdapter = {
      name: 'broken',
      stream: () => {
        throw new TypeError('private');
      },
    };
    const silent: LLMAdapter = { name: 'silent', stream: async function* () {} };
    const logs = new Logs();
    const chain = new FallbackBrain(
      { broken, silent, ok: new FakeLLM([['fine']]) },
      ['broken', 'silent', 'ok'],
      { logger: logs },
    );
    expect(await words(chain)).toEqual(['fine']);
    expect(logs.all('brain.llm.failed').map(({ fields }) => fields.error_class)).toEqual([
      'TypeError',
      'UnfinishedStream',
    ]);
    expect(logs.text).not.toContain('private');
  });
});

describe('after something was spoken', () => {
  it.each([
    [2, ['One two ', 'three']],
    [0, ['One ', 'two ', 'three']],
  ])('lets the next model continue, holding back %i words', async (holdBackWords, expected) => {
    const a = new FakeLLM([['One ', 'two ', 'three', refusal]]);
    const b = new FakeLLM([[' four', { finish: 'length' }]]);
    const { chain } = chainOf({ a, b }, { holdBackWords });
    const ctx = context();
    expect(await words(chain, ctx)).toEqual([...expected, ' four']);
    expect(b.requests[0]?.system).toBe(
      'You are a calm coach.\n\nYou were cut off while answering the last user message. ' +
        'You had already said: "One two three". Continue exactly from there without repeating any of it.',
    );
    expect(b.requests[0]?.messages).toEqual(ctx.messages);
  });

  it('ends well when the next model has nothing to add', async () => {
    const a = new FakeLLM([['All done. ', new LLMError('error', 503)]]);
    const b = new FakeLLM([[{ finish: 'stop' }]]);
    const { chain } = chainOf({ a, b }, { holdBackWords: 0 });
    expect(await words(chain)).toEqual(['All done. ']);
    expect(b.requests[0]?.system).toContain('All done.');
  });

  it('gives an own function the changed prompt', async () => {
    const chain = new FallbackBrain(
      {
        async *bad() {
          yield 'start ';
          throw new Error('private');
        },
        async *good(ctx) {
          expect(ctx.persona.prompt).toContain('start ');
          yield '';
          yield 'end';
        },
      },
      ['good'],
      { holdBackWords: 0, logger: new Logs() },
    );
    expect(await words(chain, context('s', { brainOrder: ['bad', 'good'] }))).toEqual([
      'start ',
      'end',
    ]);
    expect(chain.switchReason('s')).toBe('error');
  });
});

describe('timing', () => {
  it('releases held words without giving up the read', async () => {
    const gate = new Gate();
    const a = new FakeLLM([['partial', gate.opened, ' end']]);
    const { chain } = chainOf({ a }, { holdBackMaxSeconds: 0.001 });
    const stream = chain.respond(context());
    expect((await stream.next()).value).toBe('partial');
    expect(a.closed).toEqual([false]);
    gate.open();
    expect((await stream.next()).value).toBe(' end');
    expect((await stream.next()).done).toBe(true);
    expect(a.closed).toEqual([true]);
  });

  it.each(['first', 'idle'])('gives up a model that misses its %s limit', async (phase) => {
    const a = new FakeLLM([phase === 'idle' ? ['held', never] : [never]]);
    const b = new FakeLLM([['backup']]);
    const { chain } = chainOf(
      { a, b },
      { firstTokenTimeoutSeconds: 0.01, idleTimeoutSeconds: 0.01 },
    );
    expect(await words(chain)).toEqual(['backup']);
    expect(chain.switchReason('s')).toBe('timeout');
    expect(a.closed).toEqual([true]);
  });

  it('keeps to the limit of the whole reply', async () => {
    const a = new FakeLLM([[never]]);
    const { chain } = chainOf({ a, b: new FakeLLM([[never]]) }, { firstTokenTimeoutSeconds: 10 });
    const ctx = context();
    ctx.firstTokenDeadline = performance.now() + 10;
    expect((await answer(chain, ctx)).isExhausted).toBe(true);
    expect(a.closed).toEqual([true]);
  });
});

describe('cancelling', () => {
  it.each(['abort', 'close'])('stops the model on %s', async (mode) => {
    const a = new FakeLLM([['first', never]]);
    const { chain, logs } = chainOf({ a }, { holdBackWords: 0 });
    const stop = new AbortController();
    const stream = chain.respond(context('s', { signal: stop.signal }));
    expect((await stream.next()).value).toBe('first');
    if (mode === 'close') await stream.return();
    else {
      const next = stream.next();
      await settle(2);
      stop.abort();
      expect((await next).done).toBe(true);
    }
    expect(a.closed).toEqual([true]);
    expect(logs.entries).toEqual([]);
  });

  it('stops the model while nobody reads', async () => {
    const a = new FakeLLM([['first', never]]);
    const { chain } = chainOf({ a }, { holdBackWords: 0 });
    const stop = new AbortController();
    const stream = chain.respond(context('s', { signal: stop.signal }));
    await stream.next();
    stop.abort();
    expect(a.closed).toEqual([true]);
    expect((await stream.next()).done).toBe(true);
  });

  it('asks no model for a reply that is cancelled already', async () => {
    const a = new FakeLLM([['never']]);
    const { chain } = chainOf({ a });
    expect(await words(chain, context('s', { signal: AbortSignal.abort() }))).toEqual([]);
    expect(a.requests).toEqual([]);
  });
});

describe('models that keep failing', () => {
  it('are left out for a while, then tried once', async () => {
    let now = 0;
    const fail = [new LLMError('timeout')];
    const a = new FakeLLM([fail, fail, fail, ['yes'], fail, ['again']]);
    const b = new FakeLLM([['other']]);
    const { chain, logs } = chainOf({ a, b }, { clock: () => now, breakerThreshold: 2 });
    for (const id of ['0', '1', '2']) expect(await words(chain, context(id))).toEqual(['other']);
    expect(a.requests).toHaveLength(2);
    now = 30;
    for (const id of ['0', '1']) expect(await words(chain, context(id))).toEqual(['other']);
    expect(a.requests).toHaveLength(3);
    now = 60;
    for (const expected of ['yes', 'other', 'again'])
      expect(await words(chain)).toEqual([expected]);
    expect(logs.all('brain.llm.circuit_opened')).toHaveLength(2);
    expect(logs.all('brain.llm.circuit_closed')).toHaveLength(1);
  });

  it('are tried by one reply at a time', async () => {
    let now = 0;
    const gate = new Gate();
    const a = new FakeLLM([[new LLMError('error')], [gate.opened, 'back']]);
    const b = new FakeLLM([['other']]);
    const { chain } = chainOf({ a, b }, { clock: () => now, breakerThreshold: 1 });
    await words(chain);
    now = 30;
    const trial = words(chain, context('1'));
    await settle(2);
    expect(await words(chain, context('2'))).toEqual(['other']);
    gate.open();
    expect(await trial).toEqual(['back']);
    expect(a.requests).toHaveLength(2);
  });

  it.each(['', 'unavailable'])(
    'are all asked again when none is left, then say %j',
    async (line) => {
      const llms = {
        a: new FakeLLM([[new LLMError('error')]]),
        b: new FakeLLM([[new LLMError('error')]]),
      };
      const { chain, logs } = chainOf(llms, { breakerThreshold: 1, exhaustedLine: 'default' });
      for (let i = 0; i < 2; i += 1)
        expect(await answer(chain, context('s', { brainExhaustedLine: line }))).toEqual({
          said: line ? [line] : [],
          isExhausted: true,
        });
      expect(logs.entries.at(-1)?.fields.tried).toEqual(['a', 'b']);
      expect([llms.a.requests.length, llms.b.requests.length]).toEqual([2, 2]);
    },
  );
});

it('remembers a limited number of calls for a limited time', async () => {
  let now = 0;
  const a = new FakeLLM([[refusal]]);
  const { chain } = chainOf(
    { a, b: new FakeLLM([['ok']]) },
    { clock: () => now, maxSessions: 2, sessionTtlSeconds: 2 },
  );
  for (const id of ['1', '2', '1', '3']) await words(chain, context(id));
  expect(chain.activeLlm('1')).toBe('b');
  expect(chain.activeLlm('2')).toBeNull();
  now = 2;
  expect(chain.switchReason('1')).toBeNull();
  await words(chain, context('1'));
  expect(a.requests).toHaveLength(4);
});

it('goes on asking the only model after it refused one message', async () => {
  const only = new FakeLLM([[refusal], ['Happy to help.']]);
  const { chain } = chainOf({ only }, { exhaustedLine: 'Sorry.' });
  expect(await answer(chain)).toEqual({ said: ['Sorry.'], isExhausted: true });
  expect(await words(chain)).toEqual(['Happy to help.']);
});

it.each([[[]], [['a', 'a']], [['z']], ['a'], [[1]]])('rejects the order %j', (order) => {
  expect(() => new FallbackBrain({ a: new FakeLLM() }, order as string[])).toThrow(/brain_order/);
});

it.each([{ maxSessions: 0 }, { breakerThreshold: 0 }, { holdBackWords: -1 }])(
  'rejects the options %j',
  (options) => {
    expect(() => new FallbackBrain({ a: new FakeLLM() }, ['a'], options)).toThrow(/Invalid/);
  },
);

it('closes and checks its models', async () => {
  const closed: string[] = [];
  const model = (name: string): LLMAdapter => ({
    name,
    stream: () => new FakeLLM().stream({} as never),
    close: () => void closed.push(name),
    ready: () => (name === 'b' ? Promise.reject(new Error('not ready')) : Promise.resolve()),
  });
  const a = model('a');
  const chain = new FallbackBrain({ a, again: a, b: model('b') }, ['a', 'b']);
  await expect(chain.ready()).rejects.toThrow('not ready');
  await chain.close();
  expect(closed).toEqual(['a', 'b']);
});

type Outcome = 'error' | 'timeout' | 'empty' | 'refusal' | 'content_filter' | 'ok';
const outcomes: Outcome[] = ['error', 'timeout', 'empty', 'refusal', 'content_filter', 'ok'];

function script(name: string, outcome: Outcome): ScriptStep[] {
  if (outcome === 'ok') return [name];
  if (outcome === 'empty') return [];
  return [
    'discard',
    outcome === 'error' || outcome === 'timeout' ? new LLMError(outcome) : { finish: outcome },
  ];
}

it('asks the right models for any sequence of outcomes', async () => {
  const names = ['a', 'b', 'c'];
  const row = fc.array(fc.constantFrom(...outcomes), { minLength: 3, maxLength: 3 });
  await fc.assert(
    fc.asyncProperty(fc.array(row, { minLength: 1, maxLength: 6 }), async (turns) => {
      const scripts: Record<string, ScriptStep[][]> = { a: [], b: [], c: [] };
      const expected: { asked: string[]; said: string }[] = [];
      let start = 0;
      for (const kinds of turns) {
        const asked: string[] = [];
        let said = 'exhausted';
        for (let i = start; i < 3 && said === 'exhausted'; i += 1) {
          const [name = '', kind = 'ok'] = [names[i], kinds[i]];
          asked.push(name);
          scripts[name]?.push(script(name, kind));
          if (kind === 'ok') said = name;
          // The last model is asked again next time.
          if (kind === 'refusal' || kind === 'content_filter') start = Math.min(i + 1, 2);
        }
        expected.push({ asked, said });
      }
      const models = Object.fromEntries(names.map((name) => [name, new FakeLLM(scripts[name])]));
      const { chain } = chainOf(models, { breakerThreshold: 20, exhaustedLine: 'exhausted' });
      for (const [turn, { asked, said }] of expected.entries()) {
        const generationId = String(turn);
        const result = await answer(chain, context('s', { generationId }));
        expect(result).toEqual({ said: [said], isExhausted: said === 'exhausted' });
        const used = names.filter(
          (name) => models[name]?.requests.at(-1)?.generationId === generationId,
        );
        expect(used).toEqual(asked);
      }
    }),
    { numRuns: 45 },
  );
});
