// @vitest-environment jsdom
/**
 * Review 2 findings, browser core: N5, N6, N9, N10, N11, N12, N13, N16, N20.
 * Each test asserts what reaches the server (`/turn`, `/sessions`) or the provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnamEvent, ConnectionClosedCode } from '@anam-ai/js-sdk';
import { FakeAdapter, PersonaClient } from '../src';
import type { PersonaSession, SessionGrant, TranscriptEvent } from '../src';
import { AnamAdapter } from '../src/adapters/anam';
import { normalizeTurnText, sha256Hex, TurnController } from '../src/turn';
import canonical from '../../../contracts/ptt-canonical.json';
import type { TurnRequest } from '../src/turn';
import { browserClock } from '../src/timers';
import { conformanceContext } from './conformance/adapter.conformance';
import { createAnamSdkMock } from './contract/sdk-mocks';
import { turnAnswer } from './turn-answer';

const grant: SessionGrant = {
  session_id: 'ps_r2',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  client_token: 'r2-token-fixture',
  credentials: { type: 'anam', session_token: 'short-lived' },
  client_config: {
    start_timeout_ms: 1000,
    media_stall_ms: 60000,
    input_mode: 'hands_free',
    camera_to_provider: false,
  },
};
const user = (id: string, text: string, final: boolean): TranscriptEvent => ({
  id,
  role: 'user',
  text,
  final,
  interrupted: false,
  provider: 'anam',
});
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
/** Captured before fake timers: Web Crypto digests settle on the real event loop. */
const realSetTimeout = globalThis.setTimeout;
async function until(check: () => boolean): Promise<void> {
  for (let step = 0; step < 200; step++) {
    if (check()) return;
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((done) => realSetTimeout(done, 5));
  }
  throw new Error('Condition not reached');
}
async function flush(): Promise<void> {
  for (let step = 0; step < 25; step++) await vi.advanceTimersByTimeAsync(0);
}

let posts: Array<{ url: string; body: Record<string, unknown> }>;
let turnReply: (body: Record<string, unknown>) => Promise<Response> | undefined;
let fetcher: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
let session: PersonaSession | undefined;
const ok = (value: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: () => Promise.resolve(value) }) as Response;

beforeEach(() => {
  vi.useFakeTimers();
  posts = [];
  turnReply = () => undefined;
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(() =>
        Promise.resolve({
          getTracks: () => [],
          getAudioTracks: () => [{ stop: () => undefined }],
          getVideoTracks: () => [],
          removeTrack: () => undefined,
          addTrack: () => undefined,
          clone() {
            return this;
          },
        } as unknown as MediaStream),
      ),
      enumerateDevices: vi.fn(() => Promise.resolve([])),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  fetcher = vi.fn((url: string, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      unknown
    >;
    posts.push({ url, body });
    if (url.endsWith('/sessions'))
      return Promise.resolve(
        ok({
          ...grant,
          client_config: {
            ...grant.client_config,
            input_mode: body.input_mode ?? grant.client_config.input_mode,
          },
        }),
      );
    if (url.endsWith('/turn')) return turnReply(body) ?? Promise.resolve(ok(turnAnswer(init)));
    return Promise.resolve(ok(undefined, 204));
  });
});
afterEach(async () => {
  if (session && session.getState() !== 'ended') await session.end();
  session = undefined;
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
function client(adapter = new FakeAdapter()): PersonaClient {
  return new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => adapter, tavus: () => new FakeAdapter() },
  });
}
const turnBodies = (): Array<Record<string, unknown>> =>
  posts.filter((post) => post.url.endsWith('/turn')).map((post) => post.body);

describe('N5: initial push to talk applies before the provider starts', () => {
  it('sends the mode with create and starts the provider muted', async () => {
    const adapter = new FakeAdapter();
    session = await client(adapter).connect({ persona: 'coach', inputMode: 'push_to_talk' });
    expect(posts[0]?.body).toMatchObject({ persona: 'coach', input_mode: 'push_to_talk' });
    expect(adapter.contexts[0]?.micMuted).toBe(true);
    expect(session.getInputMode()).toBe('push_to_talk');
  });
});

describe('N6: mode changes are serialized and fail closed', () => {
  it('keeps the mic muted and refuses holds until the server confirms push to talk', async () => {
    const adapter = new FakeAdapter();
    session = await client(adapter).connect({ persona: 'coach' });
    await flush();
    let confirm: (value: Response) => void = () => undefined;
    turnReply = (body) =>
      body.action === 'mode' && body.mode === 'push_to_talk'
        ? new Promise<Response>((resolve) => {
            confirm = resolve;
          })
        : undefined;
    adapter.calls.length = 0;
    const changing = session.setInputMode('push_to_talk');
    await flush();
    expect(adapter.calls).toContain('mute:true');
    expect(session.pushToTalk(true)).toBe(false);
    expect(adapter.calls).not.toContain('mute:false');
    confirm(ok({ ok: true, mode: 'push_to_talk' }));
    await changing;
    await flush();
    expect(session.pushToTalk(true)).toBe(true);
    expect(adapter.calls).toContain('mute:false');
    session.pushToTalk(false);
    await vi.advanceTimersByTimeAsync(800);
  });
  it('stays muted when the server answers with a different mode', async () => {
    const adapter = new FakeAdapter();
    session = await client(adapter).connect({ persona: 'coach' });
    await flush();
    turnReply = (body) =>
      body.action === 'mode' ? Promise.resolve(ok({ ok: true, mode: 'hands_free' })) : undefined;
    const errors: string[] = [];
    session.on('error', (error) => errors.push(error.code));
    await session.setInputMode('push_to_talk');
    await flush();
    expect(errors).toContain('turn_mode_failed');
    expect(session.pushToTalk(true)).toBe(false);
    await vi.advanceTimersByTimeAsync(5000); // bounded retries end
  });
  it('never lets a mode change overtake a commit already in flight', async () => {
    const adapter = new FakeAdapter();
    session = await client(adapter).connect({ persona: 'coach', inputMode: 'push_to_talk' });
    await flush();
    let commit: (value: Response) => void = () => undefined;
    turnReply = (body) =>
      body.action === 'commit'
        ? new Promise<Response>((done) => {
            commit = done;
          })
        : undefined;
    session.pushToTalk(true);
    adapter.emit('transcript', user('u1', 'hello', true));
    session.pushToTalk(false);
    await until(() => turnBodies().some((body) => body.action === 'commit'));
    const after = (): unknown[] => {
      const actions = turnBodies().map((body) => body.action);
      return actions.slice(actions.indexOf('commit'));
    };
    const changing = session.setInputMode('hands_free');
    await flush();
    // The server must not switch to hands free while the commit is unanswered.
    expect(after()).toEqual(['commit']);
    commit(ok({ ok: true, mode: 'push_to_talk' }));
    await changing;
    expect(after()).toEqual(['commit', 'mode']);
    expect(adapter.calls).toContain('user:hello');
  });
});

describe('N9: a new hold invalidates an earlier answer', () => {
  it('interrupts a reply that has not started speaking yet', async () => {
    const adapter = new FakeAdapter({ reply: '' });
    session = await client(adapter).connect({ persona: 'coach', inputMode: 'push_to_talk' });
    await flush();
    session.pushToTalk(true);
    adapter.emit('transcript', user('u1', 'first', true));
    session.pushToTalk(false);
    // The commit hash settles on the real event loop: wait for the delivery itself.
    await until(() => adapter.calls.includes('user:first'));
    adapter.calls.length = 0;
    session.pushToTalk(true);
    expect(adapter.calls[0]).toBe('interrupt');
    session.pushToTalk(false);
    await vi.advanceTimersByTimeAsync(800);
  });
});

/** A turn controller with a scriptable server and provider. */
function controller(options: { echoes?: boolean; ready?: () => boolean } = {}) {
  const requests: TurnRequest[] = [];
  const delivered: string[] = [];
  const failures: string[] = [];
  const instance = new TurnController(
    {
      clock: browserClock,
      logger,
      post: (body) => {
        requests.push(body);
        return Promise.resolve(body.action === 'mode' ? body.mode : 'push_to_talk');
      },
      deliver: (text) => {
        delivered.push(text);
      },
      record: () => undefined,
      emitTurn: () => undefined,
      emitError: (error) => failures.push(error.code),
      isReady: options.ready,
      echoes: () => options.echoes ?? false,
      hash: (text) => Promise.resolve(`sha:${text}`),
    },
    'push_to_talk',
  );
  return { instance, requests, delivered, failures };
}

describe('N10: echo suppression never drops genuine speech', () => {
  it('commits "yes" said twice in a row when the provider does not echo', async () => {
    const { instance, delivered } = controller({ echoes: false });
    for (const id of ['a', 'b']) {
      instance.press();
      instance.handleTranscript(user(id, 'yes', true));
      instance.release();
      await flush();
    }
    expect(delivered).toEqual(['yes', 'yes']);
    instance.dispose();
  });
  it('commits a repeat said during a hold even when the provider echoes', async () => {
    const { instance, delivered } = controller({ echoes: true });
    for (const id of ['a', 'b']) {
      instance.press();
      instance.handleTranscript(user(id, 'yes', true));
      instance.release();
      await flush();
    }
    expect(delivered).toEqual(['yes', 'yes']);
    instance.dispose();
  });
  it('lets later words through after a partial that matched a delivered text', async () => {
    const { instance } = controller({ echoes: true });
    instance.press();
    instance.handleTranscript(user('a', 'hello', true));
    instance.release();
    await flush();
    await instance.setMode('hands_free');
    await flush();
    expect(instance.handleTranscript(user('h', 'hello', false))).toBe(false);
    expect(instance.handleTranscript(user('h', 'hello can you hear me', true))).toBe(false);
    instance.dispose();
  });
});

describe('N11: a final earlier phrase does not end a hold with newer speech', () => {
  it('waits for the final of speech that began after the last final', async () => {
    const { instance, delivered } = controller();
    instance.press();
    instance.handleTranscript(user('a', 'first part', true));
    instance.handleSpeech(true); // newer speech, no transcript yet
    instance.release();
    await flush();
    expect(delivered).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    instance.handleTranscript(user('b', 'second part', true));
    await flush();
    expect(delivered).toEqual(['first part second part']);
    instance.dispose();
  });
  it('still commits what was heard when the newer speech never gets a final', async () => {
    const { instance, delivered } = controller();
    instance.press();
    instance.handleTranscript(user('a', 'first part', true));
    instance.handleSpeech(true);
    instance.release();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(delivered).toEqual(['first part']);
    instance.dispose();
  });
});

describe('N12: turns wait locally for a live provider', () => {
  it('commits only when the provider is ready, immediately before delivery', async () => {
    let live = false;
    const { instance, requests, delivered } = controller({ ready: () => live });
    instance.press();
    instance.handleTranscript(user('a', 'during failover', true));
    instance.release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toEqual([]);
    live = true;
    instance.resume();
    await flush();
    expect(requests.map((request) => request.action)).toEqual(['commit']);
    expect(delivered).toEqual(['during failover']);
    instance.dispose();
  });
});

describe('N13: Anam typed messages need an open data channel', () => {
  async function started(sdk: ReturnType<typeof createAnamSdkMock>): Promise<AnamAdapter> {
    const media = conformanceContext();
    const adapter = new AnamAdapter(() =>
      Promise.resolve({
        createClient: () => sdk.client,
      } as unknown as typeof import('@anam-ai/js-sdk')),
    );
    const starting = adapter.start({ type: 'anam', session_token: 't' }, media.context);
    for (let step = 0; step < 10 && sdk.listenerCount() === 0; step++) await Promise.resolve();
    media.fireFrame();
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    return adapter;
  }
  it('refuses before the channel opens instead of silently dropping', async () => {
    const sdk = createAnamSdkMock();
    const adapter = await started(sdk);
    expect(() => {
      adapter.sendUserMessage('hello');
    }).toThrow(expect.objectContaining({ code: 'anam_channel_closed' }) as Error);
    sdk.emit(AnamEvent.DATA_CHANNEL_OPEN);
    adapter.sendUserMessage('hello');
    expect(sdk.userMessages).toEqual(['hello']);
    sdk.emit(AnamEvent.CONNECTION_CLOSED, ConnectionClosedCode.WEBRTC_FAILURE);
    expect(() => {
      adapter.sendUserMessage('again');
    }).toThrow();
    expect(sdk.userMessages).toEqual(['hello']);
    await adapter.stop();
  });
  it('withdraws the commit of a turn the provider refused', async () => {
    const { instance, requests, failures } = controller();
    const refusing = new TurnController(
      {
        clock: browserClock,
        logger,
        post: (body) => {
          requests.push(body);
          return Promise.resolve('push_to_talk');
        },
        deliver: () => {
          throw new Error('channel closed');
        },
        record: () => undefined,
        emitTurn: () => undefined,
        emitError: (error) => failures.push(error.code),
        hash: (text) => Promise.resolve(`sha:${text}`),
        newId: () => 't1',
      },
      'push_to_talk',
    );
    refusing.press();
    refusing.handleTranscript(user('a', 'hello', true));
    refusing.release();
    await flush();
    expect(requests).toEqual([
      { action: 'commit', turn_id: 't1', text_sha256: 'sha:hello' },
      { action: 'cancel', turn_id: 't1' },
    ]);
    expect(failures).toEqual(['turn_send_failed']);
    refusing.dispose();
    instance.dispose();
  });
});

describe('N16: automatic failover may return to a provider used earlier', () => {
  it('lets the server decide after a manual switch and back', async () => {
    const first = new FakeAdapter();
    const second = new FakeAdapter();
    const third = new FakeAdapter();
    const adapters = [first, third];
    const instance = new PersonaClient({
      baseUrl: '/persona',
      fetch: fetcher as unknown as typeof fetch,
      adapterFactories: { anam: () => adapters.shift() ?? new FakeAdapter(), tavus: () => second },
    });
    let failovers = 0;
    fetcher.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/sessions')) return Promise.resolve(ok(grant));
      if (url.endsWith('/failover')) {
        failovers++;
        const tavus = failovers % 2 === 1;
        return Promise.resolve(
          ok({
            ...grant,
            attempt: failovers + 1,
            provider: tavus ? 'tavus' : 'anam',
            remaining: tavus ? ['anam'] : ['tavus'],
            credentials: tavus
              ? {
                  type: 'tavus',
                  conversation_id: 'c1',
                  room_url: 'https://tavus.daily.co/c1',
                  meeting_token: 'm',
                }
              : grant.credentials,
          }),
        );
      }
      if (url.endsWith('/turn')) return Promise.resolve(ok(turnAnswer(init)));
      return Promise.resolve(ok(undefined, 204));
    });
    session = await instance.connect({ persona: 'coach' });
    await session.switchProvider();
    expect(session.getActiveProvider()).toBe('tavus');
    second.emit('failure', { provider: 'tavus', kind: 'webrtc_failure' });
    await flush();
    expect(session.getActiveProvider()).toBe('anam');
    expect(session.getState()).toBe('live');
  });
});

describe('N20: browser and server agree on the canonical text', () => {
  it('matches every shared fixture', async () => {
    const { cases } = canonical as {
      cases: Array<{ name: string; text: string; canonical: string; sha256: string }>;
    };
    expect(cases.length).toBeGreaterThanOrEqual(10);
    for (const item of cases) {
      expect(normalizeTurnText(item.text), item.name).toBe(item.canonical);
      expect(await sha256Hex(item.canonical), item.name).toBe(item.sha256);
    }
  });
});
