// @vitest-environment jsdom
/**
 * Review 3 findings, browser core: R5, R6, R8, R9, R10, R11, R12, R15, R17, R20, R22
 * (R18 lives in `providers.test.ts`, which replaces the provider list module).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnamEvent } from '@anam-ai/js-sdk';
import type { DailyEventObject } from '@daily-co/daily-js';
import { FakeAdapter, PersonaClient, PersonaError } from '../src';
import type {
  AdapterFactory,
  ClientAdapter,
  PersonaSession,
  SessionGrant,
  TranscriptEvent,
  TurnEvent,
} from '../src';
import { AnamAdapter } from '../src/adapters/anam';
import { DAILY_APP_MESSAGE_MAX_BYTES, TavusAdapter } from '../src/adapters/tavus';
import { Api } from '../src/api';
import { Emitter } from '../src/events';
import { browserClock } from '../src/timers';
import { TurnController } from '../src/turn';
import type { TurnRequest } from '../src/turn';
import { conformanceContext } from './conformance/adapter.conformance';
import {
  createAnamSdkMock,
  createDailySdkMock,
  LOCAL_DAILY_SESSION_ID,
} from './contract/sdk-mocks';
import { turnAnswer } from './turn-answer';

const grant: SessionGrant = {
  session_id: 'ps_r3',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  client_token: 'r3-token-fixture',
  credentials: { type: 'anam', session_token: 'short-lived' },
  client_config: {
    start_timeout_ms: 1000,
    media_stall_ms: 60000,
    input_mode: 'push_to_talk',
    camera_to_provider: false,
  },
};
const tavusCredentials = {
  type: 'tavus' as const,
  conversation_id: 'conv-1',
  room_url: 'https://tavus.daily.co/conv-1',
  meeting_token: 'short-lived',
};
const tavusGrant: SessionGrant = {
  ...grant,
  provider: 'tavus',
  remaining: ['anam'],
  credentials: tavusCredentials,
};
const user = (id: string, text: string, final: boolean, seq?: number): TranscriptEvent => ({
  id,
  role: 'user',
  text,
  final,
  interrupted: false,
  provider: 'tavus',
  seq,
});
const anamPtt = {
  anam: {
    push_to_talk: {
      endOfSpeechSensitivity: 0.7,
      silenceBeforeAutoEndTurnSeconds: 0.8,
      silenceBeforeSkipTurnSeconds: 0,
    },
    hands_free: { silenceBeforeAutoEndTurnSeconds: 5, silenceBeforeSkipTurnSeconds: 15 },
  },
};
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
let serverGrant: SessionGrant;
let reply: (url: string, body: Record<string, unknown>) => Response | undefined;
let fetcher: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
let session: PersonaSession | undefined;
const ok = (value: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: () => Promise.resolve(value) }) as Response;
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  posts = [];
  serverGrant = grant;
  reply = () => undefined;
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
    const scripted = reply(url, body);
    if (scripted) return Promise.resolve(scripted);
    if (url.endsWith('/sessions')) return Promise.resolve(ok(serverGrant));
    if (url.endsWith('/turn')) return Promise.resolve(ok(turnAnswer(init)));
    if (url.endsWith('/end')) return Promise.resolve(ok({ ok: true, stop: 'confirmed' }));
    return Promise.resolve(ok(undefined, 204));
  });
});
afterEach(async () => {
  if (session && session.getState() !== 'ended') await session.end();
  session = undefined;
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
function client(
  anam: AdapterFactory = () => new FakeAdapter(),
  tavus: AdapterFactory = () => new FakeAdapter(),
): PersonaClient {
  return new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam, tavus },
    logger,
  });
}
const turnBodies = (): Array<Record<string, unknown>> =>
  posts.filter((post) => post.url.endsWith('/turn')).map((post) => post.body);

/** Start an Anam adapter on the SDK mock and resolve once its first frame arrived. */
async function startedAnam(
  sdk: ReturnType<typeof createAnamSdkMock>,
  ptt?: Record<string, unknown>,
  inputMode: 'hands_free' | 'push_to_talk' = 'hands_free',
): Promise<AnamAdapter> {
  const media = conformanceContext();
  media.context.ptt = ptt;
  media.context.inputMode = inputMode;
  const adapter = new AnamAdapter(
    () =>
      Promise.resolve({
        createClient: () => sdk.client,
      } as unknown as typeof import('@anam-ai/js-sdk')),
    logger,
  );
  const starting = adapter.start({ type: 'anam', session_token: 't' }, media.context);
  for (let step = 0; step < 10 && sdk.listenerCount() === 0; step++) await Promise.resolve();
  media.fireFrame();
  sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
  await starting;
  return adapter;
}
const personaConfigs = (sdk: ReturnType<typeof createAnamSdkMock>): unknown[] =>
  sdk.dataMessages.map((message) => JSON.parse(message) as unknown);

/** Start a Tavus adapter on the Daily mock. */
async function startedTavus(
  sdk: ReturnType<typeof createDailySdkMock>,
): Promise<{ adapter: TavusAdapter; remove: () => void }> {
  const media = conformanceContext();
  const adapter = new TavusAdapter(
    () =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    logger,
  );
  const starting = adapter.start(tavusCredentials, media.context);
  for (let step = 0; step < 12 && sdk.listenerCount() === 0; step++) await Promise.resolve();
  sdk.emit('track-started', {
    participant: { user_id: 'tavus-replica', tracks: { video: {} } },
    type: 'video',
    track: {},
  } as DailyEventObject<'track-started'>);
  media.fireFrame();
  await starting;
  return {
    adapter,
    remove: () => {
      media.context.videoEl.remove();
    },
  };
}
function appMessage(
  sdk: ReturnType<typeof createDailySdkMock>,
  data: Record<string, unknown>,
  fromId = 'tavus-replica-session',
): void {
  sdk.emit('app-message', {
    action: 'app-message',
    data: { message_type: 'conversation', conversation_id: 'conv-1', ...data },
    fromId,
  } as DailyEventObject<'app-message'>);
}

/** A turn controller with a scriptable server and provider. */
function controller(options: { validate?: (text: string) => void } = {}) {
  const requests: TurnRequest[] = [];
  const delivered: string[] = [];
  const failures: string[] = [];
  const turns: TurnEvent[] = [];
  const recorded: string[] = [];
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
      record: (text) => () => {
        recorded.push(text);
      },
      emitTurn: (event) => turns.push(event),
      emitError: (error) => failures.push(error.code),
      validate: options.validate,
      hash: (text) => Promise.resolve(`sha:${text}`),
    },
    'push_to_talk',
  );
  return { instance, requests, delivered, failures, turns, recorded };
}

describe('R5: Anam push-to-talk turn detection', () => {
  it('sends the push-to-talk voice detection set once the data channel opens', async () => {
    const sdk = createAnamSdkMock();
    const adapter = await startedAnam(sdk, anamPtt, 'push_to_talk');
    adapter.setInputMode('push_to_talk');
    expect(sdk.dataMessages).toEqual([]);
    sdk.emit(AnamEvent.DATA_CHANNEL_OPEN);
    expect(personaConfigs(sdk)).toEqual([
      {
        message_type: 'persona_config',
        data: { voiceDetectionOptions: anamPtt.anam.push_to_talk },
      },
    ]);
    adapter.setInputMode('push_to_talk');
    expect(sdk.dataMessages).toHaveLength(1);
    await adapter.stop();
  });
  it('restores the hands-free set when leaving push to talk', async () => {
    const sdk = createAnamSdkMock();
    const adapter = await startedAnam(sdk, anamPtt, 'push_to_talk');
    sdk.emit(AnamEvent.DATA_CHANNEL_OPEN);
    adapter.setInputMode('hands_free');
    expect(personaConfigs(sdk)[1]).toEqual({
      message_type: 'persona_config',
      data: { voiceDetectionOptions: anamPtt.anam.hands_free },
    });
    await adapter.stop();
  });
  it('sends nothing when the grant carries no Anam settings or an older shape', async () => {
    for (const ptt of [undefined, { anam: { end_of_speech_sensitivity: 0.7 } }, { anam: 3 }]) {
      const sdk = createAnamSdkMock();
      const adapter = await startedAnam(sdk, ptt, 'push_to_talk');
      sdk.emit(AnamEvent.DATA_CHANNEL_OPEN);
      adapter.setInputMode('hands_free');
      expect(sdk.dataMessages).toEqual([]);
      await adapter.stop();
    }
  });
  it('logs and goes on when the SDK refuses the config message', async () => {
    const sdk = createAnamSdkMock();
    const adapter = await startedAnam(sdk, anamPtt, 'push_to_talk');
    sdk.failDataMessages(true);
    sdk.emit(AnamEvent.DATA_CHANNEL_OPEN);
    expect(logger.warn).toHaveBeenCalledWith('anam.persona_config_failed', {
      mode: 'push_to_talk',
      error_class: 'Error',
    });
    sdk.failDataMessages(false);
    adapter.setInputMode('push_to_talk');
    expect(sdk.dataMessages).toHaveLength(1);
    await adapter.stop();
  });
  it('turns an Anam SERVER_WARNING into an adapter warning', async () => {
    const sdk = createAnamSdkMock();
    const adapter = await startedAnam(sdk);
    const warnings: unknown[] = [];
    adapter.events.on('warning', (warning) => warnings.push(warning));
    sdk.emit(AnamEvent.SERVER_WARNING, 'invalid voiceDetectionOptions');
    expect(warnings).toEqual([{ provider: 'anam', detail: 'invalid voiceDetectionOptions' }]);
    await adapter.stop();
  });
  it('reports a provider warning as a non-fatal provider_warning error', async () => {
    const adapter = new FakeAdapter();
    session = await client(() => adapter).connect({ persona: 'coach' });
    const errors: PersonaError[] = [];
    session.on('error', (error) => errors.push(error));
    adapter.emit('warning', { provider: 'anam', detail: 'bad config' });
    expect(errors.map((error) => [error.code, error.provider])).toEqual([
      ['provider_warning', 'anam'],
    ]);
    expect(logger.warn).toHaveBeenCalledWith('provider.warning', {
      session_id: 'ps_r3',
      provider: 'anam',
    });
    expect(session.getState()).toBe('live');
  });
  it('passes the grant ptt settings to the adapter context', async () => {
    serverGrant = { ...grant, client_config: { ...grant.client_config, ptt: anamPtt } };
    const adapter = new FakeAdapter();
    session = await client(() => adapter).connect({ persona: 'coach' });
    expect(adapter.contexts[0]?.ptt).toEqual(anamPtt);
  });
});

describe('R6: no talking over a Tavus greeting', () => {
  const greeting = (value?: boolean): SessionGrant => ({
    ...grant,
    client_config: { ...grant.client_config, greeting: value },
  });
  it('refuses push to talk until the greeting stops', async () => {
    serverGrant = greeting(true);
    const adapter = new FakeAdapter({ greetsBeforeListening: true });
    const talk: boolean[] = [];
    session = await client(() => adapter).connect({
      persona: 'coach',
      onSession: (created) => created.on('talk', (event) => talk.push(event.available)),
    });
    expect(session.canTalk).toBe(false);
    expect(session.pushToTalk(true)).toBe(false);
    expect(adapter.calls).not.toContain('mute:false');
    expect(logger.debug).toHaveBeenCalledWith('ptt.hold_unavailable', { session_id: 'ps_r3' });
    adapter.emit('speaking', { role: 'assistant', speaking: true });
    adapter.emit('speaking', { role: 'assistant', speaking: false });
    expect(session.canTalk).toBe(true);
    expect(talk).toEqual([false, true]);
    await flush();
    expect(session.pushToTalk(true)).toBe(true);
    session.cancelTalk();
  });
  it('makes push to talk available 15 s after start without a greeting end', async () => {
    serverGrant = greeting(true);
    session = await client(() => new FakeAdapter({ greetsBeforeListening: true })).connect({
      persona: 'coach',
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(session.canTalk).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.canTalk).toBe(true);
  });
  it.each([
    ['a grant without greeting', undefined, true],
    ['a non-greeting attempt', false, true],
    ['a provider that listens while greeting', true, false],
  ])('does not gate %s', async (_name, value, greets) => {
    serverGrant = greeting(value);
    session = await client(() => new FakeAdapter({ greetsBeforeListening: greets })).connect({
      persona: 'coach',
    });
    expect(session.canTalk).toBe(true);
  });
  it('drops the gate when the session ends before the greeting stops', async () => {
    serverGrant = greeting(true);
    session = await client(() => new FakeAdapter({ greetsBeforeListening: true })).connect({
      persona: 'coach',
    });
    await session.end();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('R8: a Tavus turn must fit one app message', () => {
  it('accepts a turn whose respond envelope fits and refuses one that does not', async () => {
    const sdk = createDailySdkMock();
    const { adapter, remove } = await startedTavus(sdk);
    expect(() => {
      adapter.validateUserMessage('a'.repeat(3800));
    }).not.toThrow();
    expect(() => {
      adapter.validateUserMessage('a'.repeat(DAILY_APP_MESSAGE_MAX_BYTES));
    }).toThrow(expect.objectContaining({ code: 'turn_too_long' }) as Error);
    // UTF-8 bytes count, not characters: 1400 three-byte characters exceed the limit.
    expect(() => {
      adapter.validateUserMessage('€'.repeat(1400));
    }).toThrow(expect.objectContaining({ code: 'turn_too_long' }) as Error);
    expect(() => {
      adapter.sendUserMessage('a'.repeat(DAILY_APP_MESSAGE_MAX_BYTES));
    }).toThrow(expect.objectContaining({ code: 'turn_too_long' }) as Error);
    expect(() => {
      adapter.say('\u{1f600}'.repeat(1000));
    }).toThrow(expect.objectContaining({ code: 'say_too_long' }) as Error);
    expect(sdk.responds).toEqual([]);
    await adapter.stop();
    remove();
  });
  it('commits nothing and records nothing for an oversized turn', async () => {
    const adapter = new FakeAdapter({ maxUserMessageBytes: 10 });
    session = await client(() => adapter).connect({ persona: 'coach' });
    await flush();
    const errors: string[] = [];
    const turns: TurnEvent[] = [];
    session.on('error', (error) => errors.push(error.code));
    session.on('turn', (event) => turns.push(event));
    session.pushToTalk(true);
    adapter.emit('transcript', user('u1', 'this is far too long', true));
    session.pushToTalk(false);
    await flush();
    expect(turnBodies().filter((body) => body.action === 'commit')).toEqual([]);
    expect(adapter.calls.filter((call) => call.startsWith('user:'))).toEqual([]);
    expect(session.getTranscript()).toEqual([]);
    expect(errors).toEqual(['turn_too_long']);
    expect(turns[turns.length - 1]).toMatchObject({
      state: 'failed',
      text: 'this is far too long',
    });
  });
});

describe('R9: Tavus messages are scoped to the conversation', () => {
  it('sends the conversation id with interrupt and sensitivity', async () => {
    const sdk = createDailySdkMock();
    const { adapter, remove } = await startedTavus(sdk);
    adapter.interrupt();
    adapter.setInputMode('push_to_talk');
    expect(sdk.sent).toEqual([
      {
        message_type: 'conversation',
        event_type: 'conversation.interrupt',
        conversation_id: 'conv-1',
      },
      {
        message_type: 'conversation',
        event_type: 'conversation.sensitivity',
        conversation_id: 'conv-1',
        properties: { participant_pause_sensitivity: 'high' },
      },
    ]);
    await adapter.stop();
    remove();
  });
  it('drops messages of another conversation or sent by this browser', async () => {
    const sdk = createDailySdkMock();
    const { adapter, remove } = await startedTavus(sdk);
    const texts: string[] = [];
    adapter.events.on('transcript', (turn) => texts.push(turn.text));
    const utterance = (speech: string, seq: number) => ({
      event_type: 'conversation.utterance',
      seq,
      inference_id: `i${seq}`,
      properties: { role: 'pal', speech },
    });
    appMessage(sdk, { ...utterance('other', 1), conversation_id: 'conv-2' });
    appMessage(sdk, { ...utterance('missing', 2), conversation_id: undefined });
    appMessage(sdk, utterance('mine', 3), LOCAL_DAILY_SESSION_ID);
    appMessage(sdk, utterance('accepted', 4));
    expect(texts).toEqual(['accepted']);
    expect(logger.debug).toHaveBeenCalledWith('tavus.app_message_dropped', {
      reason: 'conversation',
    });
    expect(logger.debug).toHaveBeenCalledWith('tavus.app_message_dropped', { reason: 'sender' });
    await adapter.stop();
    remove();
  });
});

describe('R10: provider order inside a hold', () => {
  it('never lets an older partial replace a newer one', async () => {
    const { instance, delivered } = controller();
    instance.press();
    instance.handleTranscript(user('a', 'hello there', false, 5));
    instance.handleTranscript(user('a', 'hello', false, 4));
    instance.release();
    await vi.advanceTimersByTimeAsync(800);
    await flush();
    expect(delivered).toEqual(['hello there']);
    instance.dispose();
  });
  it('assembles pieces in provider sequence, not arrival order', async () => {
    const { instance, delivered } = controller();
    instance.press();
    instance.handleTranscript(user('b', 'world', true, 7));
    instance.handleTranscript(user('a', 'hello', true, 3));
    instance.release();
    await flush();
    expect(delivered).toEqual(['hello world']);
    instance.dispose();
  });
  it('keeps unsequenced pieces in first-seen order after sequenced ones', async () => {
    const { instance, delivered } = controller();
    instance.press();
    instance.handleTranscript(user('x', 'later', true));
    instance.handleTranscript(user('y', 'first', true, 1));
    instance.handleTranscript(user('z', 'last', true));
    instance.release();
    await flush();
    expect(delivered).toEqual(['first later last']);
    instance.dispose();
  });
  it('emits one speaking change for pal/replica aliases and ignores older events', async () => {
    const sdk = createDailySdkMock();
    const { adapter, remove } = await startedTavus(sdk);
    const speaking: string[] = [];
    adapter.events.on('speaking', (event) => speaking.push(`${event.role}:${event.speaking}`));
    appMessage(sdk, { event_type: 'conversation.replica.started_speaking', seq: 10 });
    appMessage(sdk, {
      event_type: 'conversation.started_speaking',
      seq: 11,
      properties: { role: 'pal' },
    });
    appMessage(sdk, {
      event_type: 'conversation.stopped_speaking',
      seq: 13,
      properties: { role: 'replica' },
    });
    appMessage(sdk, {
      event_type: 'conversation.started_speaking',
      seq: 12,
      properties: { role: 'pal' },
    });
    appMessage(sdk, {
      event_type: 'conversation.stopped_speaking',
      seq: 14,
      properties: { role: 'pal' },
    });
    expect(speaking).toEqual(['assistant:true', 'assistant:false']);
    await adapter.stop();
    remove();
  });
  it('does not re-emit a repeated speaking state at the session', async () => {
    const adapter = new FakeAdapter();
    session = await client(() => adapter).connect({ persona: 'coach' });
    const speaking: boolean[] = [];
    session.on('speaking', (event) => speaking.push(event.speaking));
    adapter.emit('speaking', { role: 'assistant', speaking: true });
    adapter.emit('speaking', { role: 'assistant', speaking: true });
    adapter.emit('speaking', { role: 'assistant', speaking: false });
    expect(speaking).toEqual([true, false]);
  });
});

describe('R11: observers attach before startup', () => {
  it('hands the session to onSession before the provider starts', async () => {
    let seenState: string | undefined;
    const adapter = new FakeAdapter();
    session = await client(() => adapter).connect({
      persona: 'coach',
      onSession: (created) => {
        seenState = created.getState();
      },
    });
    expect(seenState).toBe('idle');
  });
  it('lets observers see the initial failover, the selected provider and early captions', async () => {
    reply = (url) =>
      url.endsWith('/failover') ? ok({ ...tavusGrant, attempt: 2, remaining: [] }) : undefined;
    const second = new FakeAdapter();
    const start = second.start.bind(second);
    // A caption that arrives while the provider is still starting (before `live`).
    vi.spyOn(second, 'start').mockImplementation((credentials, context) => {
      second.emit('transcript', { ...user('t1', 'hi', true), role: 'assistant' });
      return start(credentials, context);
    });
    const seen: string[] = [];
    session = await client(
      () => new FakeAdapter({ start: 'failure' }),
      () => second,
    ).connect({
      persona: 'coach',
      onSession: (created) => {
        created.on('failover', (event) => seen.push(`failover:${event.to}:${event.reason}`));
        created.on('provider', (provider) => seen.push(`provider:${provider}`));
        created.on('transcript', (turn) => seen.push(`transcript:${turn.text}`));
      },
    });
    expect(seen).toEqual(['failover:tavus:start_failure', 'transcript:hi', 'provider:tavus']);
  });
  it('logs a throwing onSession and still connects', async () => {
    session = await client().connect({
      persona: 'coach',
      onSession: () => {
        throw new TypeError('observer bug');
      },
    });
    expect(session.getState()).toBe('live');
    expect(logger.error).toHaveBeenCalledWith('session.observer_failed', {
      session_id: 'ps_r3',
      error_class: 'TypeError',
    });
  });
});

describe('R12: listener exceptions are isolated', () => {
  it('runs every listener and logs the one that threw', () => {
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const emitter = new Emitter<{ ping: number }>(log);
    const seen: number[] = [];
    emitter.on('ping', () => {
      throw new RangeError('app bug');
    });
    emitter.on('ping', (value) => seen.push(value));
    expect(() => {
      emitter.emit('ping', 1);
    }).not.toThrow();
    expect(seen).toEqual([1]);
    expect(log.error).toHaveBeenCalledWith('listener.failed', {
      event: 'ping',
      error_class: 'RangeError',
    });
  });
  it('still asks the server to end when an error listener throws during teardown', async () => {
    const adapter = new FakeAdapter();
    vi.spyOn(adapter, 'stop').mockRejectedValue(new Error('stop failed'));
    session = await client(() => adapter).connect({ persona: 'coach' });
    session.on('error', () => {
      throw new Error('subscriber bug');
    });
    const states: string[] = [];
    session.on('state', (state) => {
      states.push(state);
      throw new Error('subscriber bug');
    });
    await expect(session.end()).resolves.toEqual({ stop: 'confirmed' });
    expect(posts.some((post) => post.url.endsWith('/end'))).toBe(true);
    expect(states).toEqual(['ended']);
  });
});

describe('R15: /end answers and server error codes', () => {
  const api = (respond: () => Response): Api =>
    new Api(
      '/persona',
      () => Promise.resolve(respond()),
      () => ({}),
    );
  it.each([
    [429, { error: 'budget_exceeded' }, 'budget_exceeded'],
    [409, { detail: { error: 'deadline_reached' } }, 'deadline_reached'],
    [409, { detail: { error: 'provider_mismatch' } }, 'provider_mismatch'],
    [410, { detail: { error: 'session_ended' } }, 'session_ended'],
    [401, { detail: { error: 'unauthorized' } }, 'unauthorized'],
    [401, {}, 'unauthorized'],
    [409, { error: 'Not A Code!' }, 'no_provider_left'],
    [502, { detail: 'oops' }, 'server_error'],
  ])('keeps the server code of a %i %j as %s', async (status, body, code) => {
    await expect(api(() => ok(body, status)).heartbeat('ps_1')).rejects.toMatchObject({
      code,
      status,
    });
  });
  it.each([
    [{ ok: true, stop: 'confirmed' }, 'confirmed'],
    [{ ok: true, stop: 'pending' }, 'pending'],
    [{ ok: true }, 'unknown'],
    [{ ok: true, stop: 'maybe' }, 'unknown'],
  ])('reads the stop state of %j', async (body, stop) => {
    await expect(api(() => ok(body)).end('ps_1')).resolves.toEqual({ stop });
  });
  it('resolves end() with a pending stop and reports it as distinct from confirmed', async () => {
    reply = (url) => (url.endsWith('/end') ? ok({ ok: true, stop: 'pending' }) : undefined);
    session = await client().connect({ persona: 'coach' });
    const ends: unknown[] = [];
    session.on('end', (value) => ends.push(value));
    expect(session.getStopState()).toBe('unknown');
    await expect(session.end()).resolves.toEqual({ stop: 'pending' });
    await expect(session.end()).resolves.toEqual({ stop: 'pending' });
    expect(ends).toEqual([{ stop: 'pending' }]);
    expect(session.getStopState()).toBe('pending');
    expect(logger.info).toHaveBeenCalledWith(
      'session.ended',
      expect.objectContaining({ stop: 'pending' }),
    );
  });
  it('surfaces budget_exceeded from session creation', async () => {
    reply = (url) =>
      url.endsWith('/sessions') ? ok({ error: 'budget_exceeded' }, 429) : undefined;
    await expect(client().connect({ persona: 'coach' })).rejects.toMatchObject({
      code: 'budget_exceeded',
      status: 429,
    });
  });
});

describe('R17: one startup deadline', () => {
  it('counts adapter loading against the same start_timeout_ms as the first video', async () => {
    reply = (url) =>
      url.endsWith('/failover') ? ok({ ...tavusGrant, attempt: 2, remaining: [] }) : undefined;
    const stalled = new FakeAdapter({ start: 'stall' });
    const instance = client(
      () =>
        new Promise<ClientAdapter>((resolve) => {
          setTimeout(() => {
            resolve(stalled);
          }, 600);
        }),
    );
    const failovers: number[] = [];
    const connecting = instance.connect({
      persona: 'coach',
      onSession: (created) => created.on('failover', () => failovers.push(Date.now())),
    });
    const started = Date.now();
    await vi.advanceTimersByTimeAsync(999);
    expect(failovers).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(failovers.map((at) => at - started)).toEqual([1000]);
    session = await connecting;
    expect(session.getActiveProvider()).toBe('tavus');
    expect(stalled.calls).toContain('stop');
  });
});

describe('R20: turn timing', () => {
  it('reports release-to-commit, commit round trip and release-to-first-audio', async () => {
    const adapter = new FakeAdapter({ reply: '' });
    let answer: (value: Response) => void = () => undefined;
    session = await client(() => adapter).connect({ persona: 'coach' });
    await flush();
    const other = fetcher.getMockImplementation();
    fetcher.mockImplementation((url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >;
      if (body.action !== 'commit') return other?.(url, init) ?? Promise.reject(new Error(url));
      posts.push({ url, body });
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    });
    const turns: TurnEvent[] = [];
    const metrics: unknown[] = [];
    session.on('turn', (event) => turns.push(event));
    session.on('metrics', (value) => metrics.push(value));
    session.pushToTalk(true);
    adapter.emit('transcript', user('u1', 'hello', true));
    session.pushToTalk(false);
    await until(() => turnBodies().some((body) => body.action === 'commit'));
    await vi.advanceTimersByTimeAsync(120);
    answer(ok({ ok: true, mode: 'push_to_talk' }));
    await flush();
    const committed = turns.find((event) => event.state === 'committed');
    expect(turns.map((event) => event.state)).toContain('accepted');
    expect(committed?.timing?.commit_rtt_ms).toBeGreaterThanOrEqual(120);
    expect(committed?.timing?.release_to_commit_ms).toBeGreaterThanOrEqual(
      committed?.timing?.commit_rtt_ms ?? Infinity,
    );
    expect(JSON.stringify(committed?.timing)).not.toContain('hello');
    await vi.advanceTimersByTimeAsync(300);
    adapter.emit('speaking', { role: 'assistant', speaking: true });
    adapter.emit('speaking', { role: 'assistant', speaking: false });
    adapter.emit('speaking', { role: 'assistant', speaking: true });
    expect(metrics).toEqual([
      {
        turn_id: committed?.turn_id,
        release_to_first_audio_ms: expect.any(Number) as number,
        source: 'adapter_speaking_event',
      },
    ]);
    const first = metrics[0] as { release_to_first_audio_ms: number };
    expect(first.release_to_first_audio_ms).toBeGreaterThanOrEqual(420);
  });
});

describe('R22: a cancelled hold is discarded', () => {
  it('drops the buffer and commits nothing', async () => {
    const { instance, requests, delivered, turns } = controller();
    instance.press();
    instance.handleTranscript(user('a', 'never mind', true));
    expect(instance.discard()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(requests).toEqual([]);
    expect(delivered).toEqual([]);
    expect(turns[turns.length - 1]).toEqual({ state: 'discarded', turn_id: turns[0]?.turn_id });
    // A late piece of the cancelled hold never joins the next one.
    instance.press();
    expect(instance.handleTranscript(user('a', 'never mind again', true))).toBe(true);
    instance.handleTranscript(user('b', 'real', true));
    instance.release();
    await flush();
    expect(delivered).toEqual(['real']);
    expect(instance.discard()).toBe(false);
    instance.dispose();
  });
  it('discards a released hold that is still settling', async () => {
    const { instance, requests, turns } = controller();
    instance.press();
    instance.handleTranscript(user('a', 'partial', false));
    instance.release();
    expect(instance.discard()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(requests).toEqual([]);
    expect(turns.map((event) => event.state)).toEqual([
      'listening',
      'listening',
      'settling',
      'discarded',
    ]);
    instance.dispose();
  });
  it('gives back a finished turn that was carried into the cancelled hold', async () => {
    let live = false;
    const delivered: string[] = [];
    const instance = new TurnController(
      {
        clock: browserClock,
        logger,
        post: () => Promise.resolve('push_to_talk'),
        deliver: (text) => {
          delivered.push(text);
        },
        record: () => undefined,
        emitTurn: () => undefined,
        emitError: () => undefined,
        isReady: () => live,
        hash: (text) => Promise.resolve(`sha:${text}`),
      },
      'push_to_talk',
    );
    instance.press();
    instance.handleTranscript(user('a', 'first', true));
    instance.release();
    await flush();
    instance.press();
    instance.handleTranscript(user('b', 'oops', true));
    instance.discard();
    live = true;
    instance.resume();
    await flush();
    expect(delivered).toEqual(['first']);
    instance.dispose();
  });
  it('keeps provider speech detection advisory: speech end does not end a hold', async () => {
    const { instance, requests } = controller();
    instance.press();
    instance.handleTranscript(user('a', 'still talking', true));
    instance.handleSpeech(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests).toEqual([]);
    instance.release();
    await flush();
    expect(requests.map((request) => request.action)).toEqual(['commit']);
    instance.dispose();
  });
  it('cancelTalk closes the mic and reports the discarded turn', async () => {
    const adapter = new FakeAdapter();
    session = await client(() => adapter).connect({ persona: 'coach' });
    await flush();
    const turns: TurnEvent[] = [];
    session.on('turn', (event) => turns.push(event));
    session.pushToTalk(true);
    adapter.emit('transcript', user('u1', 'cancel me', true));
    adapter.calls.length = 0;
    expect(session.cancelTalk()).toBe(true);
    expect(adapter.calls).toEqual(['mute:true']);
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(turnBodies().filter((body) => body.action === 'commit')).toEqual([]);
    expect(turns[turns.length - 1]?.state).toBe('discarded');
    expect(session.cancelTalk()).toBe(false);
    expect(session.pushToTalk(false)).toBe(true);
  });
  it('reports a validation failure without a PersonaError as turn_too_long', async () => {
    const { instance, failures, recorded } = controller({
      validate: () => {
        throw new Error('too big');
      },
    });
    instance.press();
    instance.handleTranscript(user('a', 'x', true));
    instance.release();
    await flush();
    expect(failures).toEqual(['turn_too_long']);
    expect(recorded).toEqual([]);
    instance.dispose();
  });
});

describe('PersonaError', () => {
  it('keeps the HTTP status of a server error', () => {
    expect(new PersonaError('budget_exceeded', 'x', undefined, undefined, 429).status).toBe(429);
  });
});
