// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonaClient } from '../src/client';
import { FakeAdapter } from '../src/adapters/fake';
import type { SessionGrant } from '../src/api';
import type { PersonaSession } from '../src/session';
import type { Logger } from '../src/logger';
import { ConformanceStream, ConformanceTrack } from './conformance/adapter.conformance';
import { authOf, turnAnswer } from './turn-answer';

const grant: SessionGrant = {
  session_id: 'ps_paths',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  client_token: 'session-token-fixture',
  credentials: { type: 'anam', session_token: 'secret-fixture' },
  client_config: {
    start_timeout_ms: 1000,
    media_stall_ms: 60000,
    input_mode: 'hands_free',
    camera_to_provider: false,
  },
};
let track: ConformanceTrack;
let request: ReturnType<typeof vi.fn>;
let logger: Logger & {
  debug: ReturnType<typeof vi.fn<(message: string, context?: Record<string, unknown>) => void>>;
  info: ReturnType<typeof vi.fn<(message: string, context?: Record<string, unknown>) => void>>;
  warn: ReturnType<typeof vi.fn<(message: string, context?: Record<string, unknown>) => void>>;
  error: ReturnType<typeof vi.fn<(message: string, context?: Record<string, unknown>) => void>>;
};
let session: PersonaSession | undefined;
let adapter: FakeAdapter;
beforeEach(() => {
  vi.useFakeTimers();
  ConformanceTrack.all.length = 0;
  Object.defineProperty(globalThis, 'MediaStream', {
    configurable: true,
    value: ConformanceStream,
  });
  track = new ConformanceTrack();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: (constraints: MediaStreamConstraints) =>
        Promise.resolve(
          new ConformanceStream([
            constraints.video ? new ConformanceTrack('video') : track,
          ]) as unknown as MediaStream,
        ),
      enumerateDevices: () => Promise.resolve([]),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  request = vi.fn((url: string, init?: RequestInit) =>
    Promise.resolve({
      ok: true,
      status: url.endsWith('/sessions') || url.endsWith('/turn') ? 200 : 204,
      json: () => Promise.resolve(url.endsWith('/turn') ? turnAnswer(init) : grant),
    } as Response),
  );
  logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  adapter = new FakeAdapter();
});
afterEach(async () => {
  if (session?.getState() !== 'ended') await session?.end();
  expect(vi.getTimerCount()).toBe(0);
  expect(ConformanceTrack.all.every((item) => item.stopped)).toBe(true);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function connect(options?: {
  adapter?: FakeAdapter;
  container?: HTMLElement;
  defaultFetch?: boolean;
}): Promise<PersonaSession> {
  const config = {
    baseUrl: '/persona',
    adapterFactories: { anam: () => options?.adapter ?? adapter },
    logger,
  };
  if (options?.defaultFetch) vi.stubGlobal('fetch', request);
  const client = new PersonaClient(
    options?.defaultFetch ? config : { ...config, fetch: request as unknown as typeof fetch },
  );
  session = await client.connect({ persona: 'coach', container: options?.container });
  return session;
}

describe('session recovery and cleanup paths', () => {
  it('exposes owned and avatar streams and dispatches interruption controls', async () => {
    const container = document.createElement('div');
    const current = await connect({ container });
    const video = container.querySelector('video');
    const audio = container.querySelector('audio');
    if (!video || !audio) throw new Error('Missing media elements');
    video.srcObject = new ConformanceStream() as unknown as MediaStream;
    audio.srcObject = new ConformanceStream() as unknown as MediaStream;
    const streams = current.getMediaStreams();
    expect(streams.microphone).toBeInstanceOf(ConformanceStream);
    expect(streams.avatarVideo).toBeInstanceOf(ConformanceStream);
    expect(streams.avatarAudio).toBeInstanceOf(ConformanceStream);
    current.interrupt();
    await current.setInputMode('hands_free');
    await current.setSpeakerDevice('default');
    expect(adapter.calls).toContain('interrupt');
    await current.end();
  });
  it('keeps the gesture state and reports an error if playback is blocked again', async () => {
    const container = document.createElement('div');
    const current = await connect({
      adapter: new FakeAdapter({ autoplayBlocked: true }),
      container,
    });
    const video = container.querySelector('video');
    if (!video) throw new Error('Missing video');
    video.play = () => Promise.reject(new DOMException('blocked', 'NotAllowedError'));
    const errors: string[] = [];
    current.on('error', (error) => {
      errors.push(error.code);
    });
    await current.resumeAudio();
    expect(current.getState()).toBe('needs_user_gesture');
    expect(errors).toEqual(['autoplay_blocked']);
  });
  it('times out a slow heartbeat and retries only on the next tick', async () => {
    let beats = 0;
    request = vi.fn((url: string) => {
      if (url.endsWith('/heartbeat')) {
        beats++;
        return new Promise<Response>(() => undefined);
      }
      return Promise.resolve({
        ok: true,
        status: url.endsWith('/sessions') ? 200 : 204,
        json: () => Promise.resolve(grant),
      } as Response);
    });
    const current = await connect();
    await vi.advanceTimersByTimeAsync(18000);
    expect(beats).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'heartbeat.failed',
      expect.objectContaining({ code: 'heartbeat_timeout' }),
    );
    await vi.advanceTimersByTimeAsync(10000);
    expect(beats).toBe(2);
    await current.end();
  });
  function respondToProviderSession(status: number): void {
    request = vi.fn((url: string, init?: RequestInit) =>
      Promise.resolve(
        url.endsWith('/provider-session')
          ? ({
              ok: status < 400,
              status,
              json: () => Promise.resolve({ detail: { error: 'x' } }),
            } as Response)
          : ({
              ok: true,
              status: url.endsWith('/sessions') || url.endsWith('/turn') ? 200 : 204,
              json: () => Promise.resolve(url.endsWith('/turn') ? turnAnswer(init) : grant),
            } as Response),
      ),
    );
  }
  function providerSessionCalls(): number {
    return request.mock.calls.filter(([url]) => String(url).endsWith('/provider-session')).length;
  }
  it('retries a transient provider-session report with bounded backoff, call stays live', async () => {
    respondToProviderSession(503);
    const current = await connect();
    const codes: string[] = [];
    current.on('error', (error) => {
      codes.push(error.code);
    });
    adapter.emit('providerSessionId', 'a1');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(providerSessionCalls()).toBe(6);
    expect(codes).toEqual([]);
    expect(current.getState()).toBe('live');
  });
  it('does not retry a provider-session report the server rejected as not ours', async () => {
    respondToProviderSession(403);
    await connect();
    adapter.emit('providerSessionId', 'a1');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(providerSessionCalls()).toBe(1);
  });
  it('falls back to a keepalive end and becomes terminal when the pagehide beacon fails', async () => {
    const current = await connect();
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: () => {
        throw new Error('beacon failed');
      },
    });
    window.dispatchEvent(new Event('pagehide'));
    expect(track.stopped).toBe(true); // media released synchronously
    const end = request.mock.calls.find((call) => String(call[0]).endsWith('/end'));
    expect(end?.[1]).toMatchObject({ keepalive: true });
    expect(authOf(end?.[1] as RequestInit | undefined)).toBe('Bearer session-token-fixture');
    await vi.advanceTimersByTimeAsync(30000);
    expect(current.getState()).toBe('ended');
    expect(adapter.calls).toContain('stop');
    expect(
      request.mock.calls.filter((call) => String(call[0]).endsWith('/heartbeat')),
    ).toHaveLength(0);
    await current.end(); // idempotent: no second /end
    expect(request.mock.calls.filter((call) => String(call[0]).endsWith('/end'))).toHaveLength(1);
  });
  it('logs and surfaces a failed keepalive end after a refused beacon', async () => {
    const current = await connect();
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => false });
    request.mockImplementation((url: string) =>
      url.endsWith('/end')
        ? Promise.reject(new TypeError('offline'))
        : Promise.resolve({ ok: true, status: 204 }),
    );
    const codes: string[] = [];
    current.on('error', (error) => codes.push(error.code));
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);
    expect(codes).toEqual(['network_error']);
    expect(logger.warn).toHaveBeenCalledWith('session.end_beacon_failed', {
      session_id: 'ps_paths',
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('session-token-fixture');
  });
  it('sends the client token on turn, heartbeat, provider-session and end', async () => {
    const current = await connect();
    adapter.emit('providerSessionId', 'a1');
    await vi.advanceTimersByTimeAsync(10_000);
    await current.end();
    const routes = request.mock.calls
      .filter((call) => !String(call[0]).endsWith('/sessions'))
      .map((call) => [String(call[0]).split('/').pop(), authOf(call[1] as RequestInit)]);
    expect(routes).toEqual([
      ['turn', 'Bearer session-token-fixture'],
      ['provider-session', 'Bearer session-token-fixture'],
      ['heartbeat', 'Bearer session-token-fixture'],
      ['end', 'Bearer session-token-fixture'],
    ]);
    expect(
      JSON.stringify([
        ...logger.info.mock.calls,
        ...logger.warn.mock.calls,
        ...logger.error.mock.calls,
      ]),
    ).not.toContain('session-token-fixture');
  });
  it('releases tracks and timers even if the server end route fails', async () => {
    request = vi.fn((url: string) =>
      Promise.resolve(
        url.endsWith('/end')
          ? ({
              ok: false,
              status: 503,
              json: () => Promise.resolve({}),
            } as Response)
          : ({ ok: true, status: 200, json: () => Promise.resolve(grant) } as Response),
      ),
    );
    const current = await connect();
    await expect(current.end()).rejects.toMatchObject({ code: 'server_error' });
    expect(current.getState()).toBe('ended');
    expect(track.stopped).toBe(true);
  });
  it('uses injected global fetch and default headers without leaking credentials to logs', async () => {
    const current = await connect({ defaultFetch: true });
    expect(
      new Headers((request.mock.calls[0]?.[1] as RequestInit).headers).get('content-type'),
    ).toBe('application/json');
    await current.end();
    expect(JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls])).not.toContain(
      'secret-fixture',
    );
  });
  it('interrupts speaking on press and reapplies camera selection to an active stream', async () => {
    const withCamera = { ...grant, client_config: { ...grant.client_config, camera: 'optional' } };
    request.mockImplementation((url: string, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: url.endsWith('/sessions') || url.endsWith('/turn') ? 200 : 204,
        json: () => Promise.resolve(url.endsWith('/turn') ? turnAnswer(init) : withCamera),
      } as Response),
    );
    const current = await connect();
    await current.setInputMode('push_to_talk');
    adapter.emit('speaking', { role: 'assistant', speaking: true });
    current.pushToTalk(true);
    expect(adapter.calls).toContain('interrupt');
    expect(await current.setCameraEnabled(true)).toEqual({ supported: true });
    await current.setCameraDevice('front');
    await current.setCameraEnabled(false);
    expect(
      ConformanceTrack.all.filter((item) => item.kind === 'video').every((item) => item.stopped),
    ).toBe(true);
  });
  it('resumes video and audio playback after a user gesture', async () => {
    const container = document.createElement('div');
    const current = await connect({
      adapter: new FakeAdapter({ autoplayBlocked: true }),
      container,
    });
    const video = container.querySelector('video');
    const audio = container.querySelector('audio');
    if (!video || !audio) throw new Error('Missing media elements');
    audio.srcObject = new ConformanceStream() as unknown as MediaStream;
    video.play = vi.fn(() => Promise.resolve());
    audio.play = vi.fn(() => Promise.resolve());
    await current.resumeAudio();
    expect(current.getState()).toBe('live');
    expect(video.play).toHaveBeenCalledOnce();
    expect(audio.play).toHaveBeenCalledOnce();
  });
});
