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
type FetchMock = (url: string, init?: RequestInit) => Promise<Response>;
let request: ReturnType<typeof vi.fn<FetchMock>>;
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
  it('starts the adapter only once for repeated session.connect calls', async () => {
    const start = vi.spyOn(adapter, 'start');
    const current = await connect();
    await Promise.all([current.connect(), current.connect()]);
    expect(start).toHaveBeenCalledOnce();
  });
  it('sends the expected attempt and keeps the adapter on a stale manual switch', async () => {
    const normal = request.getMockImplementation();
    request.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/failover'))
        return Promise.resolve(
          new Response(JSON.stringify({ detail: { error: 'stale_attempt' } }), { status: 409 }),
        );
      return normal?.(url, init) ?? Promise.reject(new Error(url));
    });
    const current = await connect();
    await expect(current.switchProvider('tavus')).rejects.toMatchObject({ status: 409 });
    const call = request.mock.calls.find(([url]) => url.endsWith('/failover'));
    expect(call?.[1]?.body).toContain('"expected_attempt":1');
    expect(current.getState()).toBe('live');
    expect(adapter.calls).not.toContain('stop');
  });
  it.each(['budget_exceeded', 'providers_failed'])(
    'does not stay live when a manual switch fails after the old provider stopped (%s)',
    async (code) => {
      const normal = request.getMockImplementation();
      request.mockImplementation((url: string, init?: RequestInit) =>
        url.endsWith('/failover')
          ? Promise.resolve(
              new Response(JSON.stringify({ detail: { error: code } }), { status: 429 }),
            )
          : (normal?.(url, init) ?? Promise.reject(new Error(url))),
      );
      const current = await connect();
      await current.switchProvider('tavus');
      expect(current.getState()).toBe('error');
      expect(adapter.calls).toContain('stop');
      expect(track.stopped).toBe(true);
    },
  );
  it('keeps the call when a switch is asked for in its last seconds', async () => {
    const normal = request.getMockImplementation();
    request.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith('/sessions')
        ? Promise.resolve(new Response(JSON.stringify({ ...grant, max_session_seconds: 60 })))
        : (normal?.(url, init) ?? Promise.reject(new Error(url))),
    );
    const current = await connect();
    await vi.advanceTimersByTimeAsync(50_000);
    await expect(current.switchProvider('tavus')).rejects.toMatchObject({
      code: 'deadline_reached',
    });
    expect(current.getState()).toBe('live');
    expect(request.mock.calls.some(([url]) => url.endsWith('/failover'))).toBe(false);
  });
  it('ignores a wrong visitor clock when enforcing the session limit', async () => {
    request.mockImplementation((url: string, init?: RequestInit) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            url.endsWith('/sessions')
              ? { ...grant, max_session_seconds: 60, deadline_at: '2020-01-01T00:00:00Z' }
              : turnAnswer(init),
          ),
        ),
      ),
    );
    const current = await connect();
    await vi.advanceTimersByTimeAsync(5000);
    expect(current.getState()).toBe('live');
  });
  it.each([401, 404, 410])('releases the local session on heartbeat HTTP %i', async (status) => {
    const normal = request.getMockImplementation();
    request.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith('/heartbeat')
        ? Promise.resolve(new Response(null, { status }))
        : (normal?.(url, init) ?? Promise.reject(new Error(url))),
    );
    const current = await connect();
    await vi.advanceTimersByTimeAsync(10000);
    expect(current.getState()).toBe('ended');
    expect(track.stopped).toBe(true);
  });
  it('sends End promptly and still beacons on page close before confirmation', async () => {
    const normal = request.getMockImplementation();
    let resolveEnd: (value: Response) => void = () => undefined;
    request.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith('/end')
        ? new Promise<Response>((resolve) => {
            resolveEnd = resolve;
          })
        : (normal?.(url, init) ?? Promise.reject(new Error(url))),
    );
    const beacon = vi.fn(() => true);
    vi.stubGlobal(
      'navigator',
      Object.create(navigator, { sendBeacon: { value: beacon }, onLine: { value: true } }),
    );
    const current = await connect();
    const ending = current.end();
    const sent = request.mock.calls.some(([url]) => url.endsWith('/end'));
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);
    resolveEnd(new Response(null, { status: 204 }));
    await ending;
    expect(sent).toBe(true);
    expect(beacon).toHaveBeenCalledOnce();
  });
  it('starts audio playback within the gesture and ignores rejection after End', async () => {
    const container = document.createElement('div');
    const current = await connect({ container });
    const video = container.querySelector('video');
    const audio = container.querySelector('audio');
    if (!video || !audio) throw new Error('Missing media elements');
    let rejectPlay: (cause: Error) => void = () => undefined;
    video.play = () =>
      new Promise((_resolve, reject) => {
        rejectPlay = reject;
      });
    audio.srcObject = new ConformanceStream() as unknown as MediaStream;
    const play = vi.fn(() => Promise.resolve());
    audio.play = play;
    const resumed = current.resumeAudio();
    const audioStarted = play.mock.calls.length === 1;
    await current.end();
    rejectPlay(new Error('blocked'));
    await resumed;
    expect(audioStarted).toBe(true);
    expect(current.getState()).toBe('ended');
  });

  it('expires at the grant deadline even when the heartbeat request hangs', async () => {
    request.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/heartbeat')) return new Promise<Response>(() => undefined);
      const body = url.endsWith('/sessions')
        ? { ...grant, max_session_seconds: 12, deadline_at: '2020-01-01T00:00:00Z' }
        : turnAnswer(init);
      return Promise.resolve(new Response(JSON.stringify(body)));
    });
    const current = await connect();
    await vi.advanceTimersByTimeAsync(12000);
    expect(current.getState()).toBe('ended');
    expect(track.stopped).toBe(true);
  });
  it('keeps push to talk muted until a differing grant mode is confirmed', async () => {
    const normal = request.getMockImplementation();
    let confirm: (response: Response) => void = () => undefined;
    request.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith('/turn')
        ? new Promise<Response>((resolve) => {
            confirm = resolve;
          })
        : (normal?.(url, init) ?? Promise.reject(new Error(url))),
    );
    const client = new PersonaClient({
      baseUrl: '/persona',
      fetch: request as unknown as typeof fetch,
      adapterFactories: { anam: () => adapter },
    });
    session = await client.connect({ persona: 'coach', inputMode: 'push_to_talk' });
    expect(session.pushToTalk(true)).toBe(false);
    confirm(new Response(JSON.stringify({ ok: true, mode: 'push_to_talk' })));
    await vi.advanceTimersByTimeAsync(0);
    expect(session.pushToTalk(true)).toBe(true);
  });
  it('removes media elements after terminal startup failure', async () => {
    const container = document.createElement('div');
    vi.spyOn(adapter, 'start').mockRejectedValue(new Error('startup failed'));
    const current = await connect({ container });
    expect(current.getState()).toBe('error');
    expect(container.querySelector('audio, video')).toBeNull();
  });
  it('suspends frame-stall detection in the background and resets it on return', async () => {
    const current = await connect();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(current.getState()).toBe('live');
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(30000);
    expect(current.getState()).toBe('live');
    hidden.mockRestore();
  });

  it('aborts a hanging session creation and releases the microphone', async () => {
    let signal: AbortSignal | null | undefined;
    request.mockImplementation((_url: string, init?: RequestInit) => {
      signal = init?.signal;
      return new Promise<Response>(() => undefined);
    });
    const client = new PersonaClient({
      baseUrl: '/persona',
      fetch: request as unknown as typeof fetch,
    });
    const pending = client.connect({ persona: 'coach' }).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(30000);
    expect(signal?.aborted).toBe(true);
    expect(track.stopped).toBe(true);
    expect(await pending).toMatchObject({ code: 'connect_timeout' });
  });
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
    await vi.advanceTimersByTimeAsync(8000);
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
    return request.mock.calls.filter(([url]) => url.endsWith('/provider-session')).length;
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
    const end = request.mock.calls.find((call) => call[0].endsWith('/end'));
    expect(end?.[1]).toMatchObject({ keepalive: true });
    expect(authOf(end?.[1])).toBe('Bearer session-token-fixture');
    await vi.advanceTimersByTimeAsync(30000);
    expect(current.getState()).toBe('ended');
    expect(adapter.calls).toContain('stop');
    expect(request.mock.calls.filter((call) => call[0].endsWith('/heartbeat'))).toHaveLength(1);
    await current.end(); // idempotent: no second /end
    expect(request.mock.calls.filter((call) => call[0].endsWith('/end'))).toHaveLength(1);
  });
  it('logs and surfaces a failed keepalive end after a refused beacon', async () => {
    const current = await connect();
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => false });
    request.mockImplementation((url: string) =>
      url.endsWith('/end')
        ? Promise.reject(new TypeError('offline'))
        : Promise.resolve(new Response(null, { status: 204 })),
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
      .filter((call) => !call[0].endsWith('/sessions'))
      .map((call) => [call[0].split('/').pop(), authOf(call[1])]);
    expect(routes).toEqual([
      ['heartbeat', 'Bearer session-token-fixture'],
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
