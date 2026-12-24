// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeTurnText, sha256Hex, TurnController } from '../src/turn';
import type { TurnEvent, TurnRequest } from '../src/turn';
import type { TranscriptEvent } from '../src/transcript';
import { PersonaError } from '../src/errors';
import { browserClock } from '../src/timers';

/** Deterministic stand-in for Web Crypto, whose digest settles outside the fake clock. */
function sha(text: string): string {
  return `sha:${text}`;
}
function last<T>(items: T[]): T | undefined {
  return items[items.length - 1];
}
function piece(id: string, text: string, final: boolean, role: 'user' | 'assistant' = 'user') {
  return { id, role, text, final, interrupted: false, provider: 'anam' } satisfies TranscriptEvent;
}

let posts: TurnRequest[];
let post: ReturnType<typeof vi.fn<(body: TurnRequest, signal: AbortSignal) => Promise<void>>>;
let delivered: string[];
let recorded: Array<{ text: string; turnId: string }>;
let turns: TurnEvent[];
let errors: PersonaError[];
let ids: number;
let attempt: number;
let controller: TurnController;
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function make(mode: 'hands_free' | 'push_to_talk' = 'push_to_talk'): TurnController {
  return new TurnController(
    {
      clock: browserClock,
      logger,
      attempt: () => attempt,
      post: (body, signal) => post(body, signal),
      deliver: (text) => {
        delivered.push(text);
      },
      record: (text, turnId) => () => {
        recorded.push({ text, turnId });
      },
      emitTurn: (event) => {
        turns.push(event);
      },
      emitError: (error) => {
        errors.push(error);
      },
      newId: () => `t${++ids}`,
      hash: (text) => Promise.resolve(sha(text)),
    },
    mode,
  );
}
/** Let queued promise work (hashing, the commit post) settle. */
async function settle(): Promise<void> {
  for (let step = 0; step < 20; step++) await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  posts = [];
  delivered = [];
  recorded = [];
  turns = [];
  errors = [];
  ids = 0;
  attempt = 1;
  post = vi.fn((body: TurnRequest) => {
    posts.push(body);
    return Promise.resolve();
  });
  controller = make();
});
afterEach(() => {
  controller.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('push to talk turn buffer', () => {
  it('commits again if the provider attempt changed before the turn was sent', async () => {
    let respond = (): void => undefined;
    post.mockImplementationOnce((body) => {
      posts.push(body);
      return new Promise<void>((resolve) => {
        respond = resolve;
      });
    });
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    attempt++;
    respond();
    await settle();
    expect(posts).toEqual([
      { action: 'commit', turn_id: 't1', text_sha256: 'sha:hello' },
      { action: 'cancel', turn_id: 't1' },
      { action: 'commit', turn_id: 't2', text_sha256: 'sha:hello' },
    ]);
    expect(delivered).toEqual(['hello']);
    expect(recorded).toEqual([{ text: 'hello', turnId: 't2' }]);
  });

  it('delivers a held turn in the confirmed mode before changing to hands free', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    await controller.setMode('hands_free');
    expect(posts.map((body) => body.action)).toEqual(['commit', 'mode']);
    expect(delivered).toEqual(['hello']);
  });
  it('withdraws a commit whose response was lost before a fresh turn can send', async () => {
    post.mockImplementationOnce((body) => {
      posts.push(body);
      return Promise.reject(new Error('lost response'));
    });
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    expect(posts).toContainEqual({ action: 'cancel', turn_id: 't1' });
    expect(delivered).toEqual([]);
    controller.press();
    controller.handleTranscript(piece('b', 'hello again', true));
    controller.release();
    await settle();
    expect(posts).toContainEqual({
      action: 'commit',
      turn_id: 't2',
      text_sha256: 'sha:hello again',
    });
    expect(delivered).toEqual(['hello again']);
  });

  it('hashes with lowercase hex SHA-256 of the UTF-8 text', async () => {
    // Expected values computed independently with node:crypto.
    expect(await sha256Hex('hello')).toBe(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    );
    expect(await sha256Hex('caf\u00e9')).toBe(
      '850f7dc43910ff890f8879c0ed26fe697c93a067ad93a7d50f466a7028a9bf4e',
    );
  });
  it('normalises whitespace for hashing and sending', () => {
    expect(normalizeTurnText('  hello \n there\tfriend  ')).toBe('hello there friend');
  });
  it('combines held pieces in order and replaces a partial with its final', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'hel', false));
    controller.handleTranscript(piece('b', 'how are', false));
    controller.handleTranscript(piece('a', 'hello there', true));
    controller.handleTranscript(piece('b', 'how are you', true));
    controller.release();
    await settle();
    expect(delivered).toEqual(['hello there how are you']);
  });
  it('commits at once on release when the last piece is final', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    expect(posts).toEqual([{ action: 'commit', turn_id: 't1', text_sha256: sha('hello') }]);
    expect(delivered).toEqual(['hello']);
  });
  it('waits a 300 ms quiet window that each new piece restarts', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'hello', false));
    controller.release();
    await vi.advanceTimersByTimeAsync(250);
    controller.handleTranscript(piece('a', 'hello again', false));
    await vi.advanceTimersByTimeAsync(250);
    expect(delivered).toEqual([]);
    await vi.advanceTimersByTimeAsync(60);
    await settle();
    expect(delivered).toEqual(['hello again']);
  });
  it('caps the wait at 800 ms after release however often pieces arrive', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'one', false));
    controller.release();
    for (let step = 1; step <= 3; step++) {
      await vi.advanceTimersByTimeAsync(200);
      controller.handleTranscript(piece('a', `one ${step}`, false));
    }
    expect(delivered).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(delivered).toEqual(['one 3']);
  });
  it('commits as soon as a pending partial becomes final after release', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'hel', false));
    controller.release();
    await vi.advanceTimersByTimeAsync(50);
    controller.handleTranscript(piece('a', 'hello', true));
    await settle();
    expect(delivered).toEqual(['hello']);
  });
  it('includes a trailing partial when no final arrives', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'first', true));
    controller.handleTranscript(piece('b', 'second par', false));
    controller.release();
    await vi.advanceTimersByTimeAsync(300);
    await settle();
    expect(delivered).toEqual(['first second par']);
  });
  it('never downgrades a final piece to a later partial', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.handleTranscript(piece('a', 'hel', false));
    controller.release();
    await settle();
    expect(delivered).toEqual(['hello']);
  });
  it('emits empty and sends nothing for a silent hold', async () => {
    controller.press();
    controller.release();
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(last(turns)).toEqual({ state: 'empty', turn_id: 't1' });
    expect(posts).toEqual([]);
    expect(delivered).toEqual([]);
    expect(recorded).toEqual([]);
  });
  it('posts the commit before sending to the provider and records one transcript entry', async () => {
    const order: string[] = [];
    post.mockImplementation((body) => {
      order.push(`post:${body.action}`);
      return Promise.resolve();
    });
    controller = make();
    const deliver = vi.fn(() => {
      order.push('deliver');
    });
    controller = new TurnController(
      {
        clock: browserClock,
        logger,
        post: (body, signal) => post(body, signal),
        deliver,
        record: (text, turnId) => () => {
          order.push(`record:${text}:${turnId}`);
        },
        emitTurn: (event) => {
          turns.push(event);
        },
        emitError: (error) => {
          errors.push(error);
        },
        newId: () => 'fixed',
        hash: (text) => Promise.resolve(sha(text)),
      },
      'push_to_talk',
    );
    controller.press();
    controller.handleTranscript(piece('a', 'hi  there', true));
    controller.release();
    await settle();
    expect(order).toEqual(['post:commit', 'deliver', 'record:hi there:fixed']);
    expect(turns.map((event) => event.state)).toEqual([
      'listening',
      'listening',
      'settling',
      'accepted',
      'committed',
    ]);
    expect(last(turns)).toEqual({
      state: 'committed',
      turn_id: 'fixed',
      text: 'hi there',
      timing: {
        release_to_commit_ms: expect.any(Number) as number,
        commit_rtt_ms: expect.any(Number) as number,
      },
    });
  });
  it('reports an error and sends nothing to the provider when the commit post fails', async () => {
    post.mockImplementation(() =>
      Promise.reject(new PersonaError('server_error', 'Server returned 500', undefined, null, 500)),
    );
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    expect(delivered).toEqual([]);
    expect(recorded).toEqual([]);
    expect(errors.map((error) => error.code)).toEqual(['turn_commit_failed']);
    expect(last(turns)).toEqual({ state: 'failed', turn_id: 't1', text: 'hello' });
  });
  it('aborts a hanging commit post after two seconds', async () => {
    let signal: AbortSignal | undefined;
    post.mockImplementationOnce((_body, given) => {
      signal = given;
      return new Promise<void>(() => undefined);
    });
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(signal?.aborted).toBe(true);
    expect(delivered).toEqual([]);
    expect(errors.map((error) => error.code)).toEqual(['turn_commit_failed']);
  });
  it('reports an error when the provider rejects the user message', async () => {
    controller = new TurnController(
      {
        clock: browserClock,
        logger,
        post: (body, signal) => post(body, signal),
        deliver: () => Promise.reject(new Error('data channel closed')),
        hash: (text) => Promise.resolve(sha(text)),
        record: (text, turnId) => () => {
          recorded.push({ text, turnId });
        },
        emitTurn: (event) => {
          turns.push(event);
        },
        emitError: (error) => {
          errors.push(error);
        },
      },
      'push_to_talk',
    );
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    expect(errors.map((error) => error.code)).toEqual(['turn_send_failed']);
    expect(last(turns)?.state).toBe('failed');
    expect(recorded).toEqual([]);
    expect(posts.map((body) => body.action)).toEqual(['commit', 'cancel']);
    expect(turns[0]?.turn_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });
  it('carries a turn not yet delivered into a new hold, so nothing answers mid-hold (N9)', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'first', false));
    controller.release();
    controller.press();
    controller.handleTranscript(piece('b', 'second', true));
    await settle();
    expect(delivered).toEqual([]);
    expect(posts).toEqual([]);
    controller.release();
    // 'first' never got a final transcript: the quiet window still applies.
    await vi.advanceTimersByTimeAsync(300);
    await settle();
    expect(delivered).toEqual(['first second']);
    expect(posts.map((body) => body.action === 'commit' && body.turn_id)).toEqual(['t2']);
  });
  it('ignores a second press while held and a release without a hold', async () => {
    controller.release();
    controller.press();
    controller.press();
    controller.handleTranscript(piece('a', 'one', true));
    controller.release();
    controller.release();
    await settle();
    expect(delivered).toEqual(['one']);
    expect(turns.filter((event) => event.state === 'settling')).toHaveLength(1);
  });
  it('emits live captions and keeps hold pieces out of the session transcript', () => {
    controller.press();
    expect(controller.handleTranscript(piece('a', 'hello', false))).toBe(true);
    expect(controller.handleTranscript(piece('z', 'avatar talk', true, 'assistant'))).toBe(false);
    expect(turns).toEqual([
      { state: 'listening', turn_id: 't1', text: '' },
      { state: 'listening', turn_id: 't1', text: 'hello' },
    ]);
  });
  it('keeps provider user transcripts outside a hold out of the transcript in push to talk', () => {
    expect(controller.handleTranscript(piece('late', 'trailing fragment', true))).toBe(true);
    expect(turns).toEqual([]);
  });
  it('drops the provider echo of a committed message once', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'hello there', true));
    controller.release();
    await settle();
    await controller.setMode('hands_free');
    // A partial is never taken as an echo: it could be the start of longer, genuine speech.
    expect(controller.handleTranscript(piece('echo', 'hello  there', false))).toBe(false);
    expect(controller.handleTranscript(piece('echo', 'hello there', true))).toBe(true);
    expect(controller.handleTranscript(piece('again', 'hello there', true))).toBe(false);
  });
  it('forgets a committed text after the echo window', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    await controller.setMode('hands_free');
    await vi.advanceTimersByTimeAsync(10000);
    expect(controller.handleTranscript(piece('echo', 'hello', true))).toBe(false);
  });
  it('passes user transcripts through in hands free mode and ignores presses', async () => {
    controller = make('hands_free');
    controller.press();
    controller.release();
    expect(controller.handleTranscript(piece('a', 'hello', true))).toBe(false);
    await settle();
    expect(turns).toEqual([]);
  });
});

describe('push to talk input mode', () => {
  it('posts the mode on change and on sync', async () => {
    await controller.setMode('hands_free');
    await controller.setMode('hands_free');
    await controller.syncMode();
    expect(posts).toEqual([
      { action: 'mode', mode: 'hands_free' },
      { action: 'mode', mode: 'hands_free' },
    ]);
  });
  it('commits an active hold when leaving push to talk', async () => {
    controller.press();
    controller.handleTranscript(piece('a', 'said before switching', false));
    await controller.setMode('hands_free');
    await settle();
    expect(delivered).toEqual(['said before switching']);
  });
  it('retries a transient mode failure with backoff and stops at the latest mode', async () => {
    let failures = 2;
    post.mockImplementation((body) => {
      posts.push(body);
      if (failures-- > 0) return Promise.reject(new PersonaError('network_error', 'down'));
      return Promise.resolve();
    });
    await controller.setMode('hands_free');
    expect(errors.map((error) => error.code)).toEqual(['turn_mode_failed']);
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(posts).toHaveLength(3);
    expect(errors).toHaveLength(1);
  });
  it('does not retry a client error and drops retries superseded by a newer mode', async () => {
    post.mockImplementation((body) => {
      posts.push(body);
      return Promise.reject(
        body.action === 'mode' && body.mode === 'hands_free'
          ? new PersonaError('network_error', 'down')
          : new PersonaError('server_error', 'Server returned 404', undefined, null, 404),
      );
    });
    await controller.setMode('hands_free');
    await controller.setMode('push_to_talk');
    await vi.advanceTimersByTimeAsync(5000);
    expect(posts).toEqual([
      { action: 'mode', mode: 'hands_free' },
      { action: 'mode', mode: 'push_to_talk' },
    ]);
  });
  it('aborts a hanging mode post after two seconds', async () => {
    post.mockImplementation((body) => {
      posts.push(body);
      return new Promise<void>(() => undefined);
    });
    const done = controller.setMode('hands_free');
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect(errors.map((error) => error.code)).toEqual(['turn_mode_failed']);
    controller.dispose();
  });
  it('dispose cancels pending waits, retries and commits', async () => {
    post.mockImplementation((body) => {
      posts.push(body);
      return body.action === 'mode'
        ? Promise.reject(new PersonaError('network_error', 'down'))
        : new Promise<void>(() => undefined);
    });
    await controller.setMode('hands_free');
    await controller.setMode('push_to_talk');
    controller.press();
    controller.handleTranscript(piece('a', 'one', true));
    controller.release();
    await settle();
    controller.press();
    controller.handleTranscript(piece('b', 'two', true));
    controller.release();
    controller.press();
    controller.handleTranscript(piece('c', 'three', false));
    controller.release();
    controller.dispose();
    await controller.syncMode();
    controller.press();
    expect(controller.handleTranscript(piece('d', 'four', true))).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    await settle();
    expect(delivered).toEqual([]);
    expect(errors.map((error) => error.code)).toEqual(['turn_mode_failed', 'turn_mode_failed']);
  });
});

describe('push to talk shutdown races', () => {
  it('stops after a commit post that succeeds just as the session ends', async () => {
    let answer: () => void = () => undefined;
    post.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          answer = resolve;
        }),
    );
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    answer();
    controller.dispose();
    await settle();
    expect(recorded).toEqual([]);
    expect(delivered).toEqual([]);
  });
  it('emits nothing more when ended while the provider takes the message', async () => {
    let accepted: () => void = () => undefined;
    controller = new TurnController(
      {
        clock: browserClock,
        logger,
        post: (body, signal) => post(body, signal),
        deliver: () =>
          new Promise<void>((resolve) => {
            accepted = resolve;
          }),
        record: () => undefined,
        emitTurn: (event) => {
          turns.push(event);
        },
        emitError: (error) => {
          errors.push(error);
        },
        hash: (text) => Promise.resolve(sha(text)),
      },
      'push_to_talk',
    );
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    controller.dispose();
    accepted();
    await settle();
    expect(turns.map((event) => event.state)).not.toContain('committed');
  });
  it('ignores a mode failure that arrives after the session ended', async () => {
    let refuse: (cause: unknown) => void = () => undefined;
    post.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          refuse = reject;
        }),
    );
    const done = controller.setMode('hands_free');
    refuse(new Error('socket closed'));
    controller.dispose();
    await done;
    expect(errors).toEqual([]);
  });
  it('reports a mode failure that is not a server error and retries it', async () => {
    post.mockImplementationOnce(() => Promise.reject(new Error('socket closed')));
    await controller.setMode('hands_free');
    expect(errors.map((error) => error.code)).toEqual(['turn_mode_failed']);
    await vi.advanceTimersByTimeAsync(500);
    expect(posts).toEqual([{ action: 'mode', mode: 'hands_free' }]);
  });
  it('keeps later commits flowing when recording one crashes', async () => {
    let calls = 0;
    controller = new TurnController(
      {
        clock: browserClock,
        logger,
        post: (body, signal) => post(body, signal),
        deliver: (text) => {
          delivered.push(text);
        },
        record: () => () => {
          if (++calls === 1) throw new Error('listener crashed');
        },
        emitTurn: () => undefined,
        emitError: () => undefined,
        hash: (text) => Promise.resolve(sha(text)),
      },
      'push_to_talk',
    );
    for (const word of ['first', 'second']) {
      controller.press();
      controller.handleTranscript(piece(word, word, true));
      controller.release();
      await settle();
    }
    expect(delivered).toEqual(['first', 'second']);
    expect(logger.error).toHaveBeenCalledWith(
      'turn.op_crashed',
      expect.objectContaining({ error_class: 'Error' }),
    );
  });
  it('bounds the remembered echo ids', async () => {
    controller = make('push_to_talk');
    for (let index = 0; index < 202; index++) {
      controller.press();
      controller.handleTranscript(piece(`u${index}`, `words ${index}`, true));
      controller.release();
      await settle();
      expect(controller.handleTranscript(piece(`echo${index}`, `words ${index}`, true))).toBe(true);
    }
    // The oldest echo id was forgotten: a late duplicate of it is treated as a new fragment.
    controller.press();
    expect(controller.handleTranscript(piece('echo0', 'words 0', true))).toBe(true);
    controller.release();
    await settle();
    expect(delivered[delivered.length - 1]).toBe('words 0');
  });
});

describe('brain change between attempts', () => {
  it('drops the hold and the turns it carried, emitting discarded for each', async () => {
    let ready = false;
    controller.dispose();
    controller = new TurnController(
      {
        clock: browserClock,
        logger,
        post: (body, signal) => post(body, signal),
        deliver: (text) => {
          delivered.push(text);
        },
        record: () => undefined,
        emitTurn: (event) => {
          turns.push(event);
        },
        emitError: (error) => {
          errors.push(error);
        },
        isReady: () => ready,
        newId: () => `t${++ids}`,
        hash: (text) => Promise.resolve(sha(text)),
      },
      'push_to_talk',
    );
    controller.press();
    controller.handleTranscript(piece('a', 'first', true));
    controller.release();
    controller.press();
    controller.handleTranscript(piece('b', 'second', true));
    controller.release();
    controller.press();
    controller.handleTranscript(piece('c', 'third', false));

    // t1 was carried into (and merged with) t2, which was carried into the open hold t3.
    expect(controller.reset()).toEqual(['t2', 't3']);

    ready = true;
    controller.resume();
    controller.handleTranscript(piece('c', 'third late', true));
    await settle();
    expect(turns.filter((event) => event.state === 'discarded').map((e) => e.turn_id)).toEqual([
      't2',
      't3',
    ]);
    expect(delivered).toEqual([]);
    expect(posts).toEqual([]);
  });

  it('drops a turn whose commit was in flight when the brain changed', async () => {
    let answer: () => void = () => undefined;
    post.mockImplementation((body: TurnRequest) => {
      posts.push(body);
      return body.action === 'commit'
        ? new Promise<void>((resolve) => {
            answer = resolve;
          })
        : Promise.resolve();
    });
    controller.press();
    controller.handleTranscript(piece('a', 'hello', true));
    controller.release();
    await settle();
    expect(posts).toEqual([{ action: 'commit', turn_id: 't1', text_sha256: sha('hello') }]);

    controller.reset();
    answer();
    await settle();

    expect(delivered).toEqual([]);
    expect(posts).toContainEqual({ action: 'cancel', turn_id: 't1' });
    expect(last(turns)).toEqual({ state: 'discarded', turn_id: 't1' });
  });

  it('applies a mode locally without a server request and syncs it later', async () => {
    await controller.setMode('hands_free', false);
    expect(posts).toEqual([]);
    expect(controller.isTransitioning()).toBe(true);
    expect(controller.canHold()).toBe(false);

    await controller.setMode('push_to_talk', false);
    expect(controller.isTransitioning()).toBe(false);

    await controller.setMode('hands_free', false);
    await controller.syncMode();
    expect(posts).toEqual([{ action: 'mode', mode: 'hands_free' }]);
    expect(controller.isTransitioning()).toBe(false);
  });

  it('ignores the answer of a mode request superseded by a local mode change', async () => {
    let answer: () => void = () => undefined;
    post.mockImplementation((body: TurnRequest) => {
      posts.push(body);
      return new Promise<void>((resolve) => {
        answer = resolve;
      });
    });
    const synced = controller.setMode('hands_free');
    await settle();
    void controller.setMode('push_to_talk', false);
    answer();
    await synced;
    expect(controller.canHold()).toBe(true);
    expect(controller.isTransitioning()).toBe(false);
  });

  it('drops a finished turn waiting for a live provider', async () => {
    controller.dispose();
    controller = new TurnController(
      {
        clock: browserClock,
        logger,
        post: (body, signal) => post(body, signal),
        deliver: (text) => {
          delivered.push(text);
        },
        record: () => undefined,
        emitTurn: (event) => {
          turns.push(event);
        },
        emitError: () => undefined,
        isReady: () => false,
        newId: () => `t${++ids}`,
        hash: (text) => Promise.resolve(sha(text)),
      },
      'push_to_talk',
    );
    controller.press();
    controller.handleTranscript(piece('a', 'waiting', true));
    controller.release();
    await settle();

    expect(controller.reset()).toEqual(['t1']);
    expect(last(turns)).toEqual({ state: 'discarded', turn_id: 't1' });
  });

  it('does nothing after dispose', () => {
    controller.dispose();
    expect(controller.reset()).toEqual([]);
  });
});
