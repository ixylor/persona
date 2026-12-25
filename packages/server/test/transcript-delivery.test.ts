/** Counterpart of `test_transcript_delivery.py`, and the dispatcher of callbacks. */
import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, type BrainContext } from '../src/index';
import { HookDispatcher } from '../src/hooks';
import { build, Gate, Logs, never, pause, spoken, until } from './kit';

async function* echo(ctx: BrainContext): AsyncGenerator<string, void> {
  yield `Re: ${ctx.messages.at(-1)?.content ?? ''}`;
}

describe('onTranscript', () => {
  it('gets the turns in order although it is slow', async () => {
    const heard: string[] = [];
    const h = await build({
      brain: echo,
      onTranscript: async (_, { text }) => {
        await pause(text === 'one' ? 20 : 0);
        heard.push(text);
      },
    });
    const call = await h.call();
    await call.ask('one');
    await call.ask('two');
    await h.idle();
    expect(heard).toEqual(['one', 'Re: one', 'two', 'Re: two']);
  });

  it('gets the last turn before the call is reported as ended', async () => {
    const heard: string[] = [];
    const h = await build({
      brain: echo,
      onTranscript: async (_, { text }) => {
        await pause(10);
        heard.push(text);
      },
      onSessionEvent: (_, { name }) => void heard.push(name),
    });
    const call = await h.call();
    await call.ask('bye');
    await call.post('end');
    await h.idle();
    expect(heard).toEqual(['started', 'bye', 'Re: bye', 'ended']);
  });

  it('gets the user turn even when its reply is never asked for', async () => {
    for (const isDisconnected of [true, false]) {
      const h = await build({ brain: echo });
      const call = await h.call();
      const reply = await call.open('still there?');
      if (isDisconnected) {
        await reply.next();
        reply.leave();
      }
      await h.idle();
      expect(h.turns.map(({ text }) => text)).toEqual(['still there?']);
    }
  });

  it('gets a turn once although the store fails right after saving it', async () => {
    class Flaky extends InMemoryStore {
      isFailing = false;
      override async appendTurn(...args: Parameters<InMemoryStore['appendTurn']>): Promise<void> {
        await super.appendTurn(...args);
        this.isFailing = args[1].role === 'user';
      }
      override async get(id: string): ReturnType<InMemoryStore['get']> {
        if (this.isFailing) {
          this.isFailing = false;
          throw new Error('store unavailable');
        }
        return super.get(id);
      }
    }
    const h = await build({ brain: echo, store: new Flaky() });
    const call = await h.call();
    const body = await call.brainBody('hello');
    expect((await h.brain(body)).status).toBe(500);
    expect(spoken(await h.brain(body))).toBe('Re: hello'); // the provider asks again
    await h.idle();
    expect((await call.history()).map(({ text }) => text)).toEqual(['hello', 'Re: hello']);
    expect(h.turns.map(({ text }) => text)).toEqual(['hello', 'Re: hello']);
  });
});

it('keeps the spoken words of a brain that ignores the cut-off', async () => {
  const gate = new Gate();
  let isSpeaking = false;
  const h = await build({
    async *brain(ctx) {
      if (ctx.messages.at(-1)?.content === 'old') {
        yield 'Already said';
        isSpeaking = true;
        await gate.opened;
        yield ' too late';
      } else yield 'New answer';
    },
  });
  const call = await h.call();
  const old = call.ask('old');
  await until(() => isSpeaking);
  await call.ask('new');
  gate.open();
  await old;
  expect(await call.history()).toEqual([
    { role: 'user', text: 'old', interrupted: false },
    { role: 'assistant', text: 'Already said', interrupted: true },
    { role: 'user', text: 'new', interrupted: false },
    { role: 'assistant', text: 'New answer', interrupted: false },
  ]);
});

describe('callbacks', () => {
  const dispatcher = (timeoutMs: number): { hooks: HookDispatcher; logs: Logs } => {
    const logs = new Logs();
    return { hooks: new HookDispatcher(logs, timeoutMs), logs };
  };

  it('that hang are left behind, and the next one runs', async () => {
    const { hooks, logs } = dispatcher(10);
    const next = vi.fn();
    hooks.dispatch({ hook: 'on_transcript', sessionId: 's', call: () => never });
    hooks.dispatch({ hook: 'on_session_event', sessionId: 's', call: next });
    await hooks.idle();
    expect(next).toHaveBeenCalledOnce();
    expect(logs.first('hook.timeout').fields).toMatchObject({
      session_id: 's',
      hook: 'on_transcript',
    });
  });

  it('that fail are logged without their message', async () => {
    const { hooks, logs } = dispatcher(1000);
    const failures = [
      () => {
        throw new TypeError('private');
      },
      () => Promise.reject(new RangeError('private')),
    ];
    for (const call of failures) hooks.dispatch({ hook: 'h', sessionId: 's', call });
    hooks.dispatch({
      hook: 'h',
      sessionId: null,
      call: () => Promise.reject(new Error('private')),
      failureEvent: 'other',
    });
    await hooks.idle();
    expect(logs.all('hook.failed').map(({ fields }) => fields.error_class)).toEqual([
      'TypeError',
      'RangeError',
    ]);
    expect(logs.has('other')).toBe(true);
    expect(logs.text).not.toContain('private');
  });

  it('of one call never delay those of another', async () => {
    const { hooks } = dispatcher(60_000);
    const gate = new Gate();
    const quick = vi.fn();
    hooks.dispatch({ hook: 'h', sessionId: 'slow', call: () => gate.opened });
    hooks.dispatch({ hook: 'h', sessionId: 'quick', call: quick });
    await until(() => quick.mock.calls.length);
    gate.open();
    await hooks.idle();
  });

  it('are counted when a shutdown gives them up, and later ones never run', async () => {
    const { hooks, logs } = dispatcher(20);
    const later = vi.fn();
    hooks.dispatch({ hook: 'h', sessionId: 'ps_1', call: () => never });
    hooks.dispatch({ hook: 'h', sessionId: 'ps_1', call: later });
    await hooks.close(1);
    expect(logs.first('hook.abandoned').fields.count).toBe(2);
    await hooks.idle();
    expect(later).not.toHaveBeenCalled();
  });
});
