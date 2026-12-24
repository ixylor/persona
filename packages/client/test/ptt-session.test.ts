// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeAdapter, PersonaClient } from '../src';
import type { PersonaSession, SessionGrant, TranscriptEvent, TurnEvent } from '../src';
import { ConformanceStream, ConformanceTrack } from './conformance/adapter.conformance';
import { authOf, turnAnswer } from './turn-answer';

const anam: SessionGrant = {
  session_id: 'ps_ptt',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  client_token: 'ptt-token-fixture',
  credentials: { type: 'anam', session_token: 'short-lived' },
  client_config: {
    start_timeout_ms: 1000,
    media_stall_ms: 60000,
    input_mode: 'push_to_talk',
    camera_to_provider: false,
  },
};
const tavus: SessionGrant = {
  ...anam,
  provider: 'tavus',
  attempt: 2,
  remaining: [],
  credentials: {
    type: 'tavus',
    conversation_id: 'c1',
    room_url: 'https://tavus.daily.co/c1',
    meeting_token: 'short-lived',
  },
};
/** SHA-256 hex digest of 'hello there how are you', computed independently with node:crypto. */
const HELLO_HASH = 'c575deb7fce3cefe98151552c37874266003614f4bd8af602a0a7b14af8bdfdb';
function last<T>(items: T[]): T | undefined {
  return items[items.length - 1];
}
const user = (id: string, text: string, final: boolean, seq?: number): TranscriptEvent => ({
  id,
  role: 'user',
  text,
  final,
  interrupted: false,
  provider: 'anam',
  seq,
});
/** Captured before fake timers are installed: Web Crypto digests settle on the real loop. */
const realSetTimeout = globalThis.setTimeout;
/** Wait (real time, fake clock frozen) until `check` holds. */
async function until(check: () => boolean): Promise<void> {
  for (let step = 0; step < 200; step++) {
    if (check()) return;
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
  }
  throw new Error('Condition not reached');
}
const sent = (adapter: FakeAdapter): string[] =>
  adapter.calls.filter((call) => call.startsWith('user:'));
let fetcher: ReturnType<typeof vi.fn>;
let turnPosts: Array<{ body: unknown; auth: string | undefined }>;
let session: PersonaSession | undefined;
let refuseTurn: boolean;
let refuseStatus: number;
let firstGrant: SessionGrant;
let nextGrant: SessionGrant;
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(
        async () => new ConformanceStream([new ConformanceTrack()]) as unknown as MediaStream,
      ),
      enumerateDevices: vi.fn(() => Promise.resolve([])),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  firstGrant = anam;
  nextGrant = tavus;
  turnPosts = [];
  refuseTurn = false;
  refuseStatus = 403;
  fetcher = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/turn')) {
      turnPosts.push({ body: JSON.parse(init?.body as string), auth: authOf(init) });
      if (refuseTurn)
        return Promise.resolve({
          ok: false,
          status: refuseStatus,
          json: () => Promise.resolve({}),
        } as Response);
    }
    const value = url.endsWith('/failover')
      ? nextGrant
      : url.endsWith('/sessions')
        ? firstGrant
        : url.endsWith('/turn')
          ? turnAnswer(init)
          : undefined;
    return Promise.resolve({
      ok: true,
      status: value === undefined ? 204 : 200,
      json: () => Promise.resolve(value),
    } as Response);
  });
});
afterEach(async () => {
  if (session && session.getState() !== 'ended') await session.end();
  session = undefined;
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
async function connect(a = new FakeAdapter(), t = new FakeAdapter()): Promise<PersonaSession> {
  const instance = new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => a, tavus: () => t },
  });
  session = await instance.connect({ persona: 'coach' });
  await flush();
  return session;
}
/** The same grant with a provider-hosted brain. */
function hosted(grant: SessionGrant): SessionGrant {
  return { ...grant, client_config: { ...grant.client_config, brain_mode: 'provider' } };
}
function commits(): unknown[] {
  return turnPosts
    .map((post) => post.body)
    .filter((body) => (body as { action?: string }).action === 'commit');
}
async function flush(): Promise<void> {
  for (let step = 0; step < 20; step++) await vi.advanceTimersByTimeAsync(0);
}
function turnEvents(current: PersonaSession): TurnEvent[] {
  const events: TurnEvent[] = [];
  current.on('turn', (event) => {
    events.push(event);
  });
  return events;
}

describe('push to talk session', () => {
  it.each(['provider', 'sdk'] as const)(
    'drops an in-progress hold on switching from %s mode to the other brain mode',
    async (brainMode) => {
      firstGrant = {
        ...anam,
        client_config: { ...anam.client_config, brain_mode: brainMode },
      };
      nextGrant = {
        ...tavus,
        client_config: {
          ...tavus.client_config,
          brain_mode: brainMode === 'sdk' ? 'provider' : 'sdk',
        },
      };
      const a = new FakeAdapter();
      const t = new FakeAdapter();
      const current = await connect(a, t);
      expect(current.pushToTalk(true)).toBe(true);
      a.emit('transcript', user('u1', 'spoken before switch', true));
      if (brainMode === 'provider') {
        expect(current.getTranscript()).toContainEqual(
          expect.objectContaining({ text: 'spoken before switch' }),
        );
      }
      await current.switchProvider();
      expect(t.contexts[0]?.micMuted).toBe(true);
      expect(current.pushToTalk(false)).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(commits()).toEqual([]);
      expect(sent(a)).toEqual([]);
      expect(sent(t)).toEqual([]);
    },
  );

  it('uses provider transcripts and only gates the microphone on hosted attempts', async () => {
    firstGrant = {
      ...anam,
      client_config: { ...anam.client_config, brain_mode: 'provider' },
    };
    const a = new FakeAdapter();
    const current = await connect(a);
    expect(current.pushToTalk(true)).toBe(true);
    expect(last(a.calls.filter((call) => call.startsWith('mute:')))).toBe('mute:false');
    a.emit('transcript', user('u1', 'handled by provider', true));
    expect(current.pushToTalk(false)).toBe(true);
    expect(last(a.calls)).toBe('mute:true');
    await vi.advanceTimersByTimeAsync(5000);
    expect(current.getTranscript()).toContainEqual(
      expect.objectContaining({ text: 'handled by provider' }),
    );
    expect(turnPosts).toEqual([]);
    expect(sent(a)).toEqual([]);
  });
  it('exposes the brain mode of the current attempt', async () => {
    firstGrant = hosted(anam);
    const current = await connect();
    expect(current.getBrainMode()).toBe('provider');
    await current.switchProvider();
    expect(current.getBrainMode()).toBe('sdk');
  });

  it('changes the input mode of a hosted attempt without a server request', async () => {
    firstGrant = hosted(anam);
    const a = new FakeAdapter();
    const current = await connect(a);
    await current.setInputMode('hands_free');
    expect(last(a.calls)).toBe('mute:false');
    await current.setInputMode('push_to_talk');
    expect(last(a.calls)).toBe('mute:true');
    expect(turnPosts).toEqual([]);
  });

  it('interrupts a speaking hosted avatar on press and cancels a hosted hold', async () => {
    firstGrant = hosted(anam);
    const a = new FakeAdapter();
    const current = await connect(a);
    a.emit('speaking', { role: 'assistant', speaking: true });
    expect(current.pushToTalk(true)).toBe(true);
    expect(a.calls).toContain('interrupt');
    expect(current.cancelTalk()).toBe(true);
    expect(last(a.calls)).toBe('mute:true');
    expect(current.cancelTalk()).toBe(false);
  });

  it('keeps the mic closed on an SDK attempt until the server confirms a mode chosen while hosted', async () => {
    firstGrant = hosted(anam);
    const a = new FakeAdapter();
    const t = new FakeAdapter();
    const current = await connect(a, t);
    await current.setInputMode('hands_free');
    await current.switchProvider();
    expect(t.contexts[0]?.micMuted).toBe(true);
    await flush();
    expect(turnPosts.map((post) => post.body)).toEqual([{ action: 'mode', mode: 'hands_free' }]);
    expect(last(t.calls)).toBe('mute:false');
  });

  it('tells the server the grant input mode once after connect, with the client token', async () => {
    const current = await connect();
    expect(current.getInputMode()).toBe('push_to_talk');
    expect(turnPosts).toEqual([
      { body: { action: 'mode', mode: 'push_to_talk' }, auth: 'Bearer ptt-token-fixture' },
    ]);
  });
  it('posts a changed input mode and the mode again after a failover', async () => {
    const a = new FakeAdapter();
    const current = await connect(a);
    await current.setInputMode('hands_free');
    expect(current.getInputMode()).toBe('hands_free');
    a.emit('failure', { provider: 'anam', kind: 'webrtc_failure' });
    await flush();
    expect(current.getActiveProvider()).toBe('tavus');
    expect(turnPosts.map((post) => post.body)).toEqual([
      { action: 'mode', mode: 'push_to_talk' },
      { action: 'mode', mode: 'hands_free' },
      { action: 'mode', mode: 'hands_free' },
    ]);
  });
  it('commits a hold as one user message, one transcript entry and one reply', async () => {
    const a = new FakeAdapter({ reply: 'Fine, thanks.' });
    const current = await connect(a);
    const events = turnEvents(current);
    current.pushToTalk(true);
    a.emit('transcript', user('u1', 'hello there', true));
    await vi.advanceTimersByTimeAsync(1500);
    a.emit('transcript', user('u2', 'how are', false));
    a.emit('transcript', user('u2', 'how are you', true));
    expect(a.calls.filter((call) => call.startsWith('user:'))).toEqual([]);
    current.pushToTalk(false);
    await until(() => sent(a).length > 0);
    await flush();
    const commit = last(turnPosts)?.body as { turn_id: string; text_sha256: string };
    expect(commit).toEqual({
      action: 'commit',
      turn_id: events[0]?.turn_id,
      text_sha256: HELLO_HASH,
    });
    expect(a.calls.filter((call) => call.startsWith('user:'))).toEqual([
      'user:hello there how are you',
    ]);
    expect(current.getTranscript().map((turn) => [turn.id, turn.role, turn.text])).toEqual([
      [`ptt:${commit.turn_id}`, 'user', 'hello there how are you'],
      ['fake:reply:1', 'assistant', 'Fine, thanks.'],
    ]);
    expect(last(events)).toEqual({
      state: 'committed',
      turn_id: commit.turn_id,
      text: 'hello there how are you',
      timing: {
        release_to_commit_ms: expect.any(Number) as number,
        commit_rtt_ms: expect.any(Number) as number,
      },
    });
  });
  it.each([
    [422, 1], // a server before 0.4.3 does not know the message: ask once
    [403, 2],
  ])('announces a new hold; after a %s answer it does so %s time(s)', async (status, times) => {
    const a = new FakeAdapter();
    const current = await connect(a);
    refuseTurn = true;
    refuseStatus = status;
    for (let hold = 0; hold < 2; hold++) {
      expect(current.pushToTalk(true)).toBe(true);
      await flush();
      expect(current.cancelTalk()).toBe(true);
    }
    const holds = turnPosts.filter((post) => (post.body as { action: string }).action === 'hold');
    expect(holds).toHaveLength(times);
    expect(current.getState()).toBe('live');
  });
  it('commits a turn again when a hold began and was cancelled meanwhile', async () => {
    const a = new FakeAdapter();
    const current = await connect(a);
    const respond = fetcher.getMockImplementation() as typeof fetch;
    let acknowledge: () => void = () => undefined;
    let delayed = false;
    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      const answer = await respond(url, init);
      if (!delayed && url.endsWith('/turn') && (init?.body as string).includes('"commit"')) {
        delayed = true;
        await new Promise<void>((resolve) => (acknowledge = resolve));
      }
      return answer;
    });
    current.pushToTalk(true);
    a.emit('transcript', user('u1', 'Yes.', true));
    current.pushToTalk(false);
    await until(() => commits().length === 1);
    current.pushToTalk(true); // the server now takes the first turn for overtaken
    current.cancelTalk();
    acknowledge();
    await until(() => sent(a).length > 0);
    const ids = commits().map((body) => (body as { turn_id: string }).turn_id);
    expect(new Set(ids).size).toBe(2);
    expect(sent(a)).toEqual(['user:Yes.']);
  });
  it('names the turn when it announces a hold', async () => {
    const a = new FakeAdapter();
    const current = await connect(a);
    const events = turnEvents(current);
    current.pushToTalk(true);
    await flush();
    expect(last(turnPosts)?.body).toEqual({
      action: 'hold',
      turn_id: events[0]?.turn_id,
      seq: 1,
    });
    current.cancelTalk();
  });
  it('does not wait for text when the last sound was only noise', async () => {
    const a = new FakeAdapter();
    const current = await connect(a);
    current.pushToTalk(true);
    a.emit('transcript', user('u1', 'Yes.', true));
    a.emit('speaking', { role: 'user', speaking: true });
    current.pushToTalk(false);
    a.emit('noise', undefined);
    await vi.advanceTimersByTimeAsync(300);
    await until(() => sent(a).length > 0);
    expect(a.calls.filter((call) => call.startsWith('user:'))).toEqual(['user:Yes.']);
  });
  it('keeps a one-word answer whose transcript arrives well after release', async () => {
    const a = new FakeAdapter();
    const current = await connect(a);
    current.pushToTalk(true);
    current.pushToTalk(false);
    await vi.advanceTimersByTimeAsync(1600);
    a.emit('transcript', user('u1', 'Yes.', true));
    await until(() => sent(a).length > 0);
    expect(a.calls.filter((call) => call.startsWith('user:'))).toEqual(['user:Yes.']);
  });
  it('interrupts a speaking avatar on press, opens the mic while held and closes it on release', async () => {
    const a = new FakeAdapter();
    const current = await connect(a);
    a.emit('speaking', { role: 'assistant', speaking: true });
    a.calls.length = 0;
    current.pushToTalk(true);
    current.pushToTalk(false);
    expect(a.calls).toEqual(['interrupt', 'mute:false', 'mute:true']);
    await vi.advanceTimersByTimeAsync(800);
  });
  it('drops the provider echo of the committed message', async () => {
    const a = new FakeAdapter({ echoUserMessage: true });
    const current = await connect(a);
    current.pushToTalk(true);
    a.emit('transcript', user('u1', 'hello', true));
    current.pushToTalk(false);
    await until(() => sent(a).length > 0);
    expect(current.getTranscript().filter((turn) => turn.role === 'user')).toHaveLength(1);
  });
  it('keeps the hold through a failover and commits to the new provider', async () => {
    const a = new FakeAdapter();
    const t = new FakeAdapter();
    const current = await connect(a, t);
    current.pushToTalk(true);
    a.emit('transcript', user('u1', 'before', true));
    a.emit('failure', { provider: 'anam', kind: 'webrtc_failure' });
    await flush();
    expect(t.contexts[0]?.micMuted).toBe(false);
    t.emit('transcript', user('t1', 'after', true));
    current.pushToTalk(false);
    await until(() => sent(t).length > 0);
    expect(a.calls.filter((call) => call.startsWith('user:'))).toEqual([]);
    expect(t.calls.filter((call) => call.startsWith('user:'))).toEqual(['user:before after']);
  });
  it('sends a turn committed while failing over once the next provider is live', async () => {
    const a = new FakeAdapter();
    const t = new FakeAdapter();
    let started: () => void = () => undefined;
    const original = t.start.bind(t);
    t.start = async (credentials, context) => {
      await new Promise<void>((resolve) => {
        started = resolve;
      });
      await original(credentials, context);
    };
    const current = await connect(a, t);
    current.pushToTalk(true);
    a.emit('transcript', user('u1', 'mid switch', true));
    a.emit('failure', { provider: 'anam', kind: 'webrtc_failure' });
    await flush();
    expect(current.getState()).toBe('connecting');
    current.pushToTalk(false);
    await vi.advanceTimersByTimeAsync(5000); // longer than any request timeout
    // N12: nothing is committed while no provider is live, so no commit can expire.
    expect(commits()).toEqual([]);
    expect(sent(t)).toEqual([]);
    started();
    await until(() => sent(t).length > 0);
    expect(current.getState()).toBe('live');
    expect(commits()).toHaveLength(1);
    expect(t.calls.filter((call) => call.startsWith('user:'))).toEqual(['user:mid switch']);
  });
  it('reports a deferred turn that the next provider refuses', async () => {
    const a = new FakeAdapter();
    const t = new FakeAdapter();
    let started: () => void = () => undefined;
    const original = t.start.bind(t);
    t.start = async (credentials, context) => {
      await new Promise<void>((resolve) => {
        started = resolve;
      });
      await original(credentials, context);
    };
    t.sendUserMessage = () => {
      throw new Error('data channel closed');
    };
    const current = await connect(a, t);
    const errors: string[] = [];
    current.on('error', (error) => {
      errors.push(error.code);
    });
    current.pushToTalk(true);
    a.emit('transcript', user('u1', 'mid switch', true));
    a.emit('failure', { provider: 'anam', kind: 'webrtc_failure' });
    await flush();
    current.pushToTalk(false);
    await flush();
    started();
    await until(() => errors.length > 0);
    expect(errors).toEqual(['turn_send_failed']);
    // The undelivered commit is withdrawn so it can admit no later brain call (N13).
    await flush();
    const commit = commits()[0] as { turn_id: string };
    expect(turnPosts.map((post) => post.body)).toContainEqual({
      action: 'cancel',
      turn_id: commit.turn_id,
    });
  });
  it('orders the committed entry before a reply when the provider numbers its turns', async () => {
    const a = new FakeAdapter({ reply: 'unused' });
    const current = await connect(a);
    a.emit('transcript', { ...user('g', 'Hi, I am the avatar', true, 4), role: 'assistant' });
    current.pushToTalk(true);
    a.emit('transcript', user('u1', 'hello', true, 5));
    current.pushToTalk(false);
    await until(() => sent(a).length > 0);
    a.emit('transcript', { ...user('r', 'Hello to you', true, 6), role: 'assistant' });
    expect(
      current
        .getTranscript()
        .filter((turn) => turn.id !== 'fake:reply:1')
        .map((turn) => turn.text),
    ).toEqual(['Hi, I am the avatar', 'hello', 'Hello to you']);
  });
  it('cancels a settling turn on end and sends nothing', async () => {
    const a = new FakeAdapter();
    const current = await connect(a);
    current.pushToTalk(true);
    a.emit('transcript', user('u1', 'half a sen', false));
    current.pushToTalk(false);
    await current.end();
    await vi.advanceTimersByTimeAsync(1000);
    expect(turnPosts.map((post) => (post.body as { action: string }).action)).toEqual([
      'mode',
      'hold',
    ]);
    expect(a.calls.filter((call) => call.startsWith('user:'))).toEqual([]);
  });
  it('surfaces a refused mode change as a non-fatal error', async () => {
    const current = await connect();
    const errors: string[] = [];
    current.on('error', (error) => {
      errors.push(error.code);
    });
    refuseTurn = true;
    await current.setInputMode('hands_free');
    expect(errors).toEqual(['turn_mode_failed']);
    expect(current.getState()).toBe('live');
  });
  it('shows user fragments in hands free mode as before', async () => {
    firstGrant = { ...anam, client_config: { ...anam.client_config, input_mode: 'hands_free' } };
    const a = new FakeAdapter();
    const current = await connect(a);
    a.emit('transcript', user('u1', 'hello', true));
    expect(current.getTranscript().map((turn) => turn.text)).toEqual(['hello']);
  });
});
