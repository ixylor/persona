// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonaClient, PersonaSession, DeviceManager, FakeAdapter } from '../src';
import type { SessionGrant } from '../src';
import { Api } from '../src/api';
import { browserClock } from '../src/timers';
import { TranscriptStore } from '../src/transcript';
import { ConformanceStream, ConformanceTrack } from './conformance/adapter.conformance';
import { turnAnswer } from './turn-answer';

const anam: SessionGrant = {
  session_id: 'ps_1',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  credentials: { type: 'anam', session_token: 'short-lived' },
  client_config: {
    start_timeout_ms: 1000,
    media_stall_ms: 1000,
    input_mode: 'hands_free',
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
function currentGrant(grant: SessionGrant) {
  return {
    ...grant,
    session_id: 'ps_' + 'a'.repeat(26),
    client_token: 'a'.repeat(43),
    deadline_at: new Date(Date.now() + 900_000).toISOString(),
    max_session_seconds: 900,
    client_config: { ...grant.client_config, ptt: {} },
  };
}
const response = (value: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: () => Promise.resolve(value) }) as Response;
let fetcher: ReturnType<typeof vi.fn>;
function mediaStream(options: MediaStreamConstraints = { audio: true }): MediaStream {
  const tracks: ConformanceTrack[] = [];
  if (options.audio) {
    const device = options.audio === true ? undefined : options.audio.deviceId;
    const exact =
      device && !Array.isArray(device) && typeof device === 'object' ? device.exact : device;
    tracks.push(new ConformanceTrack('audio', typeof exact === 'string' ? exact : undefined));
  }
  if (options.video) tracks.push(new ConformanceTrack('video'));
  return new ConformanceStream(tracks) as unknown as MediaStream;
}
beforeEach(() => {
  vi.useFakeTimers();
  ConformanceTrack.all.length = 0;
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async (options: MediaStreamConstraints) => mediaStream(options)),
      enumerateDevices: vi.fn(() => Promise.resolve([])),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  fetcher = vi.fn((url: string, init?: RequestInit) =>
    Promise.resolve(
      response(
        url.endsWith('/failover')
          ? tavus
          : url.endsWith('/sessions')
            ? anam
            : url.endsWith('/turn')
              ? turnAnswer(init)
              : url.endsWith('/heartbeat')
                ? { ok: true, rejoin: false }
                : undefined,
      ),
    ),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
/** Serve `grant` from `POST /sessions` instead of the default Anam grant. */
function serveFirstGrant(grant: SessionGrant): void {
  fetcher.mockImplementation((url: string, init?: RequestInit) =>
    Promise.resolve(
      response(
        url.endsWith('/sessions') ? grant : url.endsWith('/turn') ? turnAnswer(init) : undefined,
      ),
    ),
  );
}
function client(a = new FakeAdapter(), t = new FakeAdapter()) {
  return {
    client: new PersonaClient({
      baseUrl: '/persona',
      fetch: fetcher as unknown as typeof fetch,
      adapterFactories: { anam: () => a, tavus: () => t },
    }),
    a,
    t,
  };
}
async function directSession(a: FakeAdapter, t = new FakeAdapter()): Promise<PersonaSession> {
  const media = new DeviceManager();
  await media.requestPermissions({ audio: true, video: false });
  return new PersonaSession(
    anam,
    new Api('/persona', fetcher as unknown as typeof fetch, () => ({})),
    { anam: () => a, tavus: () => t },
    media,
    browserClock,
  );
}

describe('PersonaClient', () => {
  it('prepares the microphone, fetches the customer grant, then starts the adapter', async () => {
    const { client: instance, a } = client();
    const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
    const issueGrant = vi.fn(async () => currentGrant(anam));
    const start = vi.spyOn(a, 'start');

    await instance.prepareMicrophone();
    expect(fetcher).not.toHaveBeenCalled();
    const grant = await issueGrant();
    const session = await instance.connect({ grant });
    await session.end();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledBefore(issueGrant);
    expect(issueGrant).toHaveBeenCalledBefore(start);
    expect(fetcher).not.toHaveBeenCalledWith('/persona/sessions', expect.anything());
  });

  it('ends a supplied grant with its capability when the microphone was not prepared', async () => {
    const { client: instance, a } = client();
    const grant = currentGrant(anam);

    const result = await instance.connect({ grant }).then(
      async (session) => {
        await session.end();
      },
      (cause: unknown) => cause,
    );

    expect(result).toMatchObject({ code: 'microphone_not_ready' });
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(a.contexts).toHaveLength(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/persona/sessions/${grant.session_id}/end`);
    expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${grant.client_token}`);
  });

  it.each([
    ['NotAllowedError', 'mic_permission_denied'],
    ['NotFoundError', 'mic_not_found'],
    ['OverconstrainedError', 'mic_not_found'],
    ['NotReadableError', 'mic_in_use'],
  ])('surfaces %s as %s during microphone pre-flight', async (name, code) => {
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
      new DOMException('Cannot open microphone', name),
    );
    const { client: instance } = client();

    await expect(instance.prepareMicrophone()).rejects.toMatchObject({ code });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('releases a prepared microphone when the user cancels before fetching a grant', async () => {
    const { client: instance } = client();
    await instance.prepareMicrophone();
    const track = instance.devices.getStream()?.getAudioTracks()[0];
    instance.releaseMicrophone();

    expect(track?.readyState).toBe('ended');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('starts no session during a long microphone prompt for a customer endpoint', async () => {
    const { client: instance, a } = client();
    const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
    getUserMedia.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(mediaStream()), 60_000)),
    );
    const createSession = vi.fn(async () => currentGrant(anam));
    const start = vi.spyOn(a, 'start');

    const connecting = instance.connect({ createSession });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(createSession).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await (await connecting).end();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledBefore(createSession);
    expect(createSession).toHaveBeenCalledBefore(start);
  });

  it('heartbeats while an adapter is starting after microphone pre-flight', async () => {
    const adapter = new FakeAdapter({ start: 'stall' });
    const { client: instance } = client(adapter);
    const controller = new AbortController();
    const grant = currentGrant(anam);
    const creating = vi.fn(async () => ({
      ...grant,
      client_config: { ...grant.client_config, start_timeout_ms: 60_000 },
    }));

    const connecting = instance.connect({ createSession: creating, signal: controller.signal });
    await vi.waitFor(() => expect(adapter.calls).toContain('start'));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(creating).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/heartbeat'))).toHaveLength(
      1,
    );
    controller.abort();
    await expect(connecting).rejects.toMatchObject({ code: 'aborted' });
  });

  it.each([anam, tavus])('starts a delayed $provider customer session muted', async (grant) => {
    const adapter = new FakeAdapter();
    const start = adapter.start.bind(adapter);
    let signalEntered: () => void = () => undefined;
    let releaseStart: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    vi.spyOn(adapter, 'start').mockImplementation(async (credentials, context) => {
      await start(credentials, context);
      signalEntered();
      await ready;
    });
    const instance = client(adapter, adapter).client;
    const createSession = vi.fn(async () => currentGrant(grant));
    const connecting = instance.connect({ createSession, inputMode: 'push_to_talk' });
    await entered;
    const initial = adapter.contexts[0];
    releaseStart();
    const session = await connecting;
    await session.end();

    expect(createSession).toHaveBeenCalledWith(
      { inputMode: 'push_to_talk' },
      expect.any(AbortSignal),
    );
    expect(initial).toMatchObject({ inputMode: 'push_to_talk', micMuted: true });
  });

  it('starts a supplied hands-free grant muted when the caller requests push to talk', async () => {
    const { client: instance, a } = client();
    await instance.prepareMicrophone();
    const session = await instance.connect({
      grant: currentGrant(anam),
      inputMode: 'push_to_talk',
    });
    await session.end();
    expect(a.contexts[0]).toMatchObject({ inputMode: 'push_to_talk', micMuted: true });
  });

  it.each([undefined, 123, 'too-short', ' '.repeat(43)])(
    'rejects a customer capability of %s before starting the adapter',
    async (client_token) => {
      const { client: instance, a } = client();
      const result = await instance
        .connect({ createSession: async () => ({ ...currentGrant(anam), client_token }) })
        .then(
          async (session) => {
            await session.end();
            return undefined;
          },
          (cause: unknown) => cause,
        );
      expect(result).toMatchObject({ code: 'invalid_grant' });
      expect(a.contexts).toHaveLength(0);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([
    { session_id: 'bad-id' },
    { max_session_seconds: undefined },
    { deadline_at: undefined },
    { client_config: anam.client_config },
  ])('rejects an incomplete current customer grant %j before startup', async (patch) => {
    const { client: instance, a } = client();
    const result = await instance.connect({ grant: { ...currentGrant(anam), ...patch } }).then(
      async (session) => {
        await session.end();
        return undefined;
      },
      (cause: unknown) => cause,
    );
    expect(result).toMatchObject({ code: 'invalid_grant' });
    expect(a.contexts).toHaveLength(0);
  });

  it('rejects a malformed customer grant without any requests', async () => {
    await expect(client().client.connect({ grant: {} })).rejects.toMatchObject({
      code: 'invalid_grant',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('preserves the SDK code in a customer error body passed as a grant', async () => {
    await expect(
      client().client.connect({ grant: { detail: { error: 'anam_voice_not_found' } } }),
    ).rejects.toMatchObject({ code: 'anam_voice_not_found' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reads the SDK error and status from a failed response from the customer endpoint', async () => {
    const createSession = vi.fn(
      async () => new Response(JSON.stringify({ error: 'preflight_unavailable' }), { status: 503 }),
    );
    await expect(client().client.connect({ createSession })).rejects.toMatchObject({
      code: 'preflight_unavailable',
      status: 503,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('exposes a read-only session id across provider switches', async () => {
    const instance = client().client;
    const session = await instance.connect({ persona: 'coach' });
    try {
      expect(session.id).toBe(anam.session_id);
      expect(Reflect.set(session, 'id', 'wrong')).toBe(false);
      await session.switchProvider('tavus');
      expect(session.id).toBe(anam.session_id);
    } finally {
      await session.end();
    }
  });

  it('uses the current global fetch with its browser receiver for create, heartbeat and end', async () => {
    const checkReceiver = function (this: unknown, url: string) {
      if (this !== globalThis && this !== undefined) throw new TypeError('Illegal invocation');
      return Promise.resolve(
        response(
          url.endsWith('/sessions')
            ? { ...anam, client_config: { ...anam.client_config, media_stall_ms: 60000 } }
            : undefined,
        ),
      );
    };
    const initial = vi.fn(checkReceiver);
    vi.stubGlobal('fetch', initial);
    const instance = new PersonaClient({
      baseUrl: '/persona',
      adapterFactories: { anam: () => new FakeAdapter() },
    });
    const request = vi.fn(checkReceiver);
    vi.stubGlobal('fetch', request);

    const session = await instance.connect({ persona: 'coach' });
    try {
      await vi.advanceTimersByTimeAsync(10000);
    } finally {
      await session.end();
    }

    expect(initial).not.toHaveBeenCalled();
    // Turn-mode posts (/turn) also flow through it; the session lifecycle calls are checked here.
    expect(request.mock.calls.map(([url]) => url).filter((url) => !url.endsWith('/turn'))).toEqual([
      '/persona/sessions',
      '/persona/sessions/ps_1/heartbeat',
      '/persona/sessions/ps_1/heartbeat',
      '/persona/sessions/ps_1/end',
    ]);
  });

  it('reports unsupported media before creating a server session', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
    const instance = client().client;
    const failure: unknown = await instance.connect({ persona: 'coach' }).catch((e: unknown) => e);
    expect(failure).toMatchObject({ code: 'media_unsupported' });
    expect((failure as Error).message).toMatch(/HTTPS or localhost/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('shares the in-flight connection while waiting for microphone permission', async () => {
    let allow: (stream: MediaStream) => void = () => undefined;
    const permission = new Promise<MediaStream>((resolve) => {
      allow = resolve;
    });
    const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
    getUserMedia.mockReturnValue(permission);
    const instance = client().client;

    const first = instance.connect({ persona: 'coach' });
    const second = instance.connect({ persona: 'coach' });
    allow(mediaStream());
    const sessions = await Promise.all([first, second]);
    await Promise.all(sessions.map((session) => session.end()));

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(sessions[1]).toBe(sessions[0]);
    expect(fetcher.mock.calls.filter(([url]) => url === '/persona/sessions')).toHaveLength(1);
  });

  it('starts a fresh connect once the in-flight one is aborted', async () => {
    const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
    getUserMedia.mockReturnValueOnce(new Promise<MediaStream>(() => undefined));
    const instance = client().client;
    const controller = new AbortController();
    const first = instance.connect({ persona: 'coach', signal: controller.signal });

    controller.abort();
    const second = instance.connect({ persona: 'coach' });

    expect(second).not.toBe(first);
    await expect(first).rejects.toMatchObject({ code: 'aborted' });
    await (await second).end();
  });

  it('ends each distinct unused grant with its own token while sharing duplicate grants', async () => {
    const instance = client().client;
    const firstGrant = currentGrant(tavus);
    const otherGrant = {
      ...firstGrant,
      session_id: 'ps_' + 'b'.repeat(26),
      client_token: 'b'.repeat(43),
    };
    const first = instance.connect({ grant: firstGrant });
    expect(instance.connect({ grant: { ...firstGrant } })).toBe(first);
    const second = instance.connect({ grant: otherGrant });
    await Promise.all([
      expect(first).rejects.toMatchObject({ code: 'microphone_not_ready' }),
      expect(second).rejects.toMatchObject({ code: 'connect_in_progress' }),
    ]);
    expect(
      (fetcher.mock.calls as Array<[string, RequestInit]>).map(([url, init]) => [
        url,
        new Headers(init.headers).get('Authorization'),
      ]),
    ).toEqual(
      [firstGrant, otherGrant].map(({ session_id, client_token }) => [
        `/persona/sessions/${session_id}/end`,
        `Bearer ${client_token}`,
      ]),
    );
  });

  it('keeps the microphone claimed by an immediate retry after aborting a pending customer request', async () => {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const instance = client().client;
    const controller = new AbortController();
    let finishFirst: (grant: SessionGrant) => void = () => undefined;
    const pending = new Promise<SessionGrant>((resolve) => {
      finishFirst = resolve;
    });
    const createSession = vi.fn(() => pending);
    await instance.prepareMicrophone();
    const first = instance.connect({ createSession, signal: controller.signal });
    await vi.waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    const firstRejected = expect(first).rejects.toMatchObject({ code: 'aborted' });
    controller.abort();
    const second = instance.connect({
      createSession: async () => currentGrant(tavus),
    });
    await firstRejected;
    const session = await second;
    const unused = { ...currentGrant(anam), session_id: 'ps_' + 'b'.repeat(26) };
    finishFirst(unused);
    await vi.waitFor(() => {
      expect(
        fetcher.mock.calls.some(([url]) => url === `/persona/sessions/${unused.session_id}/end`),
      ).toBe(true);
    });
    expect(session.getState()).toBe('live');
    await session.end();
  });

  it.each([
    ['customer error', 'anam_voice_not_found'],
    ['malformed grant', 'invalid_grant'],
    ['aborted signal', 'aborted'],
    ['different device', 'microphone_not_ready'],
  ])('releases the prepared microphone on a direct grant failure (%s)', async (scenario, code) => {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const instance = client().client;
    const controller = new AbortController();
    await instance.prepareMicrophone({ deviceId: 'original' });
    const track = instance.devices.getStream()?.getAudioTracks()[0];
    if (scenario === 'aborted signal') controller.abort();
    const grant =
      scenario === 'customer error'
        ? { detail: { error: code } }
        : scenario === 'malformed grant'
          ? {}
          : currentGrant(tavus);
    await expect(
      instance.connect({
        grant,
        signal: controller.signal,
        devices: scenario === 'different device' ? { mic: 'another' } : undefined,
      }),
    ).rejects.toMatchObject({ code });
    expect(track?.readyState).toBe('ended');
  });

  it('fails over and stops the server session when a provider module fails to load', async () => {
    const fallback = new FakeAdapter();
    const instance = new PersonaClient({
      baseUrl: '/persona',
      fetch: fetcher as unknown as typeof fetch,
      adapterFactories: {
        anam: () => Promise.reject(new Error('chunk load failed')),
        tavus: () => fallback,
      },
    });
    const session = await instance.connect({ persona: 'coach' });
    expect(session.getActiveProvider()).toBe('tavus');
    expect(session.getState()).toBe('live');
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/failover'))).toHaveLength(
      1,
    );
    await session.end();
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/end'))).toHaveLength(1);
  });
  it('does not allocate a new stall timeout for each video frame', async () => {
    const a = new FakeAdapter();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const session = await directSession(a);
    await session.connect();
    const timersAtLive = setTimeoutSpy.mock.calls.length;
    for (let frame = 0; frame < 30; frame++) a.emit('videoFrame', undefined);
    expect(setTimeoutSpy.mock.calls.length).toBe(timersAtLive);
    await session.end();
    setTimeoutSpy.mockRestore();
  });
  it('requests a grant and connects with a cloned stream', async () => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach', metadata: { source: 'test' } });
    expect(session.getState()).toBe('live');
    expect(a.calls).toContain('start');
    expect(a.contexts[0]?.micStream).not.toBe(instance.devices.getStream());
    expect(fetcher).toHaveBeenCalledWith(
      '/persona/sessions',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ persona: 'coach', metadata: { source: 'test' } }),
      }),
    );
    await session.end();
  });
  it('connects directly to a Tavus grant', async () => {
    fetcher = vi.fn(() => Promise.resolve(response(tavus)));
    const { client: instance, t } = client();
    const session = await instance.connect({ persona: 'coach' });
    expect(session.getActiveProvider()).toBe('tavus');
    expect(t.calls).toContain('start');
    await session.end();
  });
  it('emits the connecting state sequence', async () => {
    const session = await directSession(new FakeAdapter());
    const states: string[] = [];
    session.on('state', (state) => states.push(state));
    await session.connect();
    expect(states).toEqual(['connecting', 'live']);
    await session.end();
  });
  it('exposes a browser gesture recovery path for blocked autoplay', async () => {
    const container = document.createElement('div');
    const { client: instance } = client(new FakeAdapter({ autoplayBlocked: true }));
    const session = await instance.connect({ persona: 'coach', container });
    expect(session.getState()).toBe('needs_user_gesture');
    const video = container.querySelector('video');
    if (!video) throw new Error('Video element missing');
    video.play = vi.fn(() => Promise.resolve());
    await session.resumeAudio();
    expect(session.getState()).toBe('live');
    await session.end();
  });
  it('stops the old adapter before starting the next provider', async () => {
    const { client: instance, a, t } = client();
    const session = await instance.connect({ persona: 'coach' });
    const events: unknown[] = [];
    session.on('failover', (event) => events.push(event));
    await session.switchProvider();
    expect(a.calls).toContain('stop');
    expect(t.calls).toContain('start');
    expect(t.contexts[0]?.videoEl).toBe(a.contexts[0]?.videoEl);
    expect(session.getActiveProvider()).toBe('tavus');
    expect(events).toEqual([{ from: 'anam', to: 'tavus', reason: 'manual', manual: true }]);
    await session.end();
  });
  it('caps a stalled adapter teardown at three seconds before switching', async () => {
    const a = new FakeAdapter();
    a.stop = async () => {
      await new Promise<void>(() => undefined);
    };
    const t = new FakeAdapter();
    const { client: instance } = client(a, t);
    const session = await instance.connect({ persona: 'coach' });
    const switching = session.switchProvider();
    await vi.advanceTimersByTimeAsync(3000);
    await switching;
    expect(t.calls).toContain('start');
    await session.end();
  });
  it('latches duplicate failures', async () => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    a.emit('failure', { provider: 'anam', kind: 'webrtc_failure' });
    a.emit('failure', { provider: 'anam', kind: 'webrtc_failure' });
    await vi.waitFor(() => {
      expect(session.getActiveProvider()).toBe('tavus');
    });
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/failover'))).toHaveLength(
      1,
    );
    await session.end();
  });
  it('waits for failover when a start both emits failure and rejects', async () => {
    const a = new FakeAdapter();
    a.start = () => {
      a.emit('failure', { provider: 'anam', kind: 'webrtc_failure' });
      return Promise.reject(new Error('start rejected'));
    };
    const { client: instance } = client(a);
    const session = await instance.connect({ persona: 'coach' });
    expect(session.getActiveProvider()).toBe('tavus');
    expect(session.getState()).toBe('live');
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/failover'))).toHaveLength(
      1,
    );
    await session.end();
  });
  it('stops the provider if microphone denial arrives during start', async () => {
    const a = new FakeAdapter();
    a.start = async () => {
      a.emit('failure', { provider: 'anam', kind: 'mic_permission_denied' });
      await new Promise<void>(() => undefined);
    };
    const { client: instance } = client(a);
    const session = await instance.connect({ persona: 'coach' });
    expect(session.getState()).toBe('error');
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/end'))).toHaveLength(1);
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/failover'))).toHaveLength(
      0,
    );
    await session.end();
  });
  it('mutes, interrupts and ignores repeated push to talk presses', async () => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    await session.setInputMode('push_to_talk');
    a.emit('speaking', { role: 'assistant', speaking: true });
    session.pushToTalk(true);
    session.pushToTalk(true);
    session.pushToTalk(false);
    expect(a.calls.filter((call) => call === 'interrupt')).toHaveLength(1);
    expect(a.calls.slice(-4)).toEqual(['mute:true', 'interrupt', 'mute:false', 'mute:true']);
    await session.setInputMode('push_to_talk');
    expect(a.calls.filter((call) => call === 'mode:push_to_talk')).toHaveLength(1);
    await session.end();
  });
  it('keeps transcripts through failover', async () => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    a.emit('transcript', {
      id: '1',
      role: 'user',
      text: 'Hi',
      final: true,
      interrupted: false,
      provider: 'anam',
    });
    await session.switchProvider();
    expect(session.getTranscript()).toHaveLength(1);
    await session.end();
  });
  it('sends a beacon on pagehide, becomes terminal and removes the listener', async () => {
    const beacon = vi.fn(() => true);
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    window.dispatchEvent(new Event('pagehide'));
    expect(beacon).toHaveBeenCalledWith('/persona/sessions/ps_1/end', expect.any(Blob));
    await session.end();
    expect(session.getState()).toBe('ended');
    expect(a.calls).toContain('stop');
    window.dispatchEvent(new Event('pagehide'));
    expect(beacon).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/end'))).toHaveLength(0);
  });
  it('ends idempotently', async () => {
    const { client: instance } = client();
    const session = await instance.connect({ persona: 'coach' });
    await Promise.all([session.end(), session.end()]);
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/end'))).toHaveLength(1);
  });
  it('fails over when the first provider rejects during start', async () => {
    const { client: instance, a, t } = client(new FakeAdapter({ start: 'failure' }));
    const session = await instance.connect({ persona: 'coach' });
    expect(a.calls).toContain('stop');
    expect(t.calls).toContain('start');
    expect(session.getActiveProvider()).toBe('tavus');
    await session.end();
  });
  it('fails over after the start watchdog expires', async () => {
    const { client: instance } = client(new FakeAdapter({ start: 'stall' }));
    const pending = instance.connect({ persona: 'coach' });
    await vi.advanceTimersByTimeAsync(1000);
    const session = await pending;
    expect(session.getActiveProvider()).toBe('tavus');
    await session.end();
  });
  it.each([
    'media_stall',
    'CONNECTION_CLOSED_CODE_WEBRTC_FAILURE',
    'CONNECTION_CLOSED_CODE_SIGNALLING_CLIENT_CONNECTION_FAILURE',
  ])('tries to rejoin before switching after %s', async (kind) => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    const reasons: string[] = [];
    fetcher.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.endsWith('/failover'))
        return Promise.resolve(response({ ...turnAnswer(init), rejoin: false }));
      const body = JSON.parse(init?.body as string) as { reason: string; target?: string };
      reasons.push(body.reason);
      if (body.target === 'anam')
        return Promise.resolve(response({ error: 'providers_failed' }, 502));
      return Promise.resolve(response(tavus));
    });
    if (kind === 'media_stall') await vi.advanceTimersByTimeAsync(1000);
    else a.emit('failure', { provider: 'anam', kind });
    await vi.waitFor(() => {
      expect(session.getActiveProvider()).toBe('tavus');
    });
    expect(reasons).toEqual(['network', 'provider_down']);
    await session.end();
  });
  it('surfaces no_provider_left on server 409', async () => {
    fetcher = vi.fn((url: string) =>
      Promise.resolve(
        response(
          url.endsWith('/failover') ? { error: 'no_provider_left' } : anam,
          url.endsWith('/failover') ? 409 : 200,
        ),
      ),
    );
    const { client: instance } = client();
    const session = await instance.connect({ persona: 'coach' });
    const errors: string[] = [];
    session.on('error', (error) => errors.push(error.code));
    await expect(session.switchProvider()).rejects.toMatchObject({ code: 'no_provider_left' });
    expect(session.getState()).toBe('live');
    expect(errors).toContain('no_provider_left');
    await session.end();
  });
  it('surfaces a failover server error without retrying', async () => {
    fetcher = vi.fn((url: string) =>
      Promise.resolve(
        response(
          url.endsWith('/failover') ? { error: 'busy' } : anam,
          url.endsWith('/failover') ? 503 : 200,
        ),
      ),
    );
    const { client: instance } = client();
    const session = await instance.connect({ persona: 'coach' });
    await session.switchProvider();
    expect(session.getState()).toBe('error');
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/failover'))).toHaveLength(
      1,
    );
    await session.end();
  });
  it('tries the next server grant when a failover provider also fails to start', async () => {
    let switches = 0;
    fetcher = vi.fn((url: string) => {
      if (url.endsWith('/failover'))
        return Promise.resolve(
          ++switches === 1 ? response(tavus) : response({ error: 'no_provider_left' }, 409),
        );
      return Promise.resolve(response(anam));
    });
    const {
      client: instance,
      a,
      t,
    } = client(new FakeAdapter({ start: 'failure' }), new FakeAdapter({ start: 'failure' }));
    const session = await instance.connect({ persona: 'coach' });
    expect(session.getState()).toBe('error');
    expect(switches).toBe(2);
    expect(a.calls).toContain('stop');
    expect(t.calls).toContain('stop');
    await session.end();
  });
  it('does not fail over for normal close or microphone denial', async () => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    a.emit('failure', { provider: 'anam', kind: 'CONNECTION_CLOSED_CODE_NORMAL' });
    expect(session.getState()).toBe('live');
    a.emit('failure', { provider: 'anam', kind: 'mic_permission_denied' });
    expect(session.getState()).toBe('error');
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/failover'))).toHaveLength(
      0,
    );
    await session.end();
  });
  it('creates no server session when the microphone is denied', async () => {
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
      new DOMException('Permission denied', 'NotAllowedError'),
    );
    const { client: instance, a } = client();
    await expect(instance.connect({ persona: 'coach' })).rejects.toMatchObject({
      code: 'mic_permission_denied',
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(a.calls).toEqual([]);
  });
  it('never calls the customer endpoint when the microphone is denied', async () => {
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
      new DOMException('Permission denied', 'NotAllowedError'),
    );
    const createSession = vi.fn(async () => currentGrant(anam));
    const { client: instance, a } = client();

    await expect(instance.connect({ createSession })).rejects.toMatchObject({
      code: 'mic_permission_denied',
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(a.contexts).toHaveLength(0);
  });
  it('ends a grant if the microphone is unplugged while the customer endpoint is pending', async () => {
    const { client: instance, a } = client();
    const grant = currentGrant(anam);
    const createSession = async () => {
      instance.devices.getStream()?.getAudioTracks()[0]?.stop();
      return grant;
    };

    await expect(instance.connect({ createSession })).rejects.toMatchObject({
      code: 'microphone_not_ready',
    });
    expect(a.contexts).toHaveLength(0);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      '/persona/sessions/' + grant.session_id + '/end',
      expect.anything(),
    );
  });
  it('ends the session if the microphone stops during adapter startup', async () => {
    const { client: instance, a } = client();
    const start = a.start.bind(a);
    vi.spyOn(a, 'start').mockImplementation(async (credentials, context) => {
      instance.devices.getStream()?.getAudioTracks()[0]?.stop();
      await start(credentials, context);
    });

    const session = await instance.connect({ createSession: async () => currentGrant(anam) });

    expect(session.getState()).toBe('error');
    expect(a.calls).toContain('stop');
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/end'))).toHaveLength(1);
    await session.end();
  });
  it('fails over on an explicit close from the Anam server', async () => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    a.emit('failure', {
      provider: 'anam',
      kind: 'CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION',
    });
    await vi.waitFor(() => {
      expect(session.getActiveProvider()).toBe('tavus');
    });
    await session.end();
  });
  it('ends near the configured session limit on an Anam server close', async () => {
    fetcher = vi.fn(() =>
      Promise.resolve(
        response({
          ...anam,
          client_config: { ...anam.client_config, max_session_seconds: 10, media_stall_ms: 20000 },
        }),
      ),
    );
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    await vi.advanceTimersByTimeAsync(5000);
    a.emit('failure', {
      provider: 'anam',
      kind: 'CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION',
    });
    await vi.waitFor(() => {
      expect(session.getState()).toBe('ended');
    });
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/failover'))).toHaveLength(
      0,
    );
  });
  it('uses the server grant allowance: a provider close at the cap ends, never fails over', async () => {
    fetcher = vi.fn(() =>
      Promise.resolve(
        response({
          ...anam,
          max_session_seconds: 10,
          deadline_at: '2026-12-19T12:00:10+00:00',
          client_config: { ...anam.client_config, media_stall_ms: 20000 },
        }),
      ),
    );
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    await vi.advanceTimersByTimeAsync(5000);
    a.emit('failure', {
      provider: 'anam',
      kind: 'CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION',
    });
    await vi.waitFor(() => {
      expect(session.getState()).toBe('ended');
    });
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/failover'))).toHaveLength(
      0,
    );
  });
  it('ends normally when time runs out in the middle of a manual switch', async () => {
    fetcher = vi.fn((url: string, init?: RequestInit) =>
      Promise.resolve(
        url.endsWith('/failover')
          ? ({
              ok: false,
              status: 409,
              json: () => Promise.resolve({ detail: { error: 'switch_out_of_time' } }),
            } as Response)
          : response(
              url.endsWith('/sessions')
                ? anam
                : url.endsWith('/turn')
                  ? turnAnswer(init)
                  : undefined,
            ),
      ),
    );
    const { client: instance } = client();
    const session = await instance.connect({ persona: 'coach' });
    const codes: string[] = [];
    session.on('error', (error) => {
      codes.push(error.code);
    });
    await session.switchProvider();
    await vi.waitFor(() => {
      expect(session.getState()).toBe('ended');
    });
    expect(codes).toEqual([]);
  });
  it('ends normally when the server refuses failover because session time is used up', async () => {
    fetcher = vi.fn((url: string, init?: RequestInit) =>
      Promise.resolve(
        url.endsWith('/failover')
          ? ({
              ok: false,
              status: 409,
              json: () => Promise.resolve({ detail: { error: 'deadline_reached' } }),
            } as Response)
          : response(
              url.endsWith('/sessions')
                ? anam
                : url.endsWith('/turn')
                  ? turnAnswer(init)
                  : undefined,
            ),
      ),
    );
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    const codes: string[] = [];
    session.on('error', (error) => {
      codes.push(error.code);
    });
    a.emit('failure', { provider: 'anam', kind: 'webrtc_failure' });
    await vi.waitFor(() => {
      expect(session.getState()).toBe('ended');
    });
    expect(codes).toEqual([]);
  });
  it('keeps the call when the server refuses a manual switch for lack of time', async () => {
    fetcher = vi.fn((url: string, init?: RequestInit) =>
      Promise.resolve(
        url.endsWith('/failover')
          ? ({
              ok: false,
              status: 409,
              json: () => Promise.resolve({ detail: { error: 'deadline_reached' } }),
            } as Response)
          : response(
              url.endsWith('/sessions')
                ? anam
                : url.endsWith('/turn')
                  ? turnAnswer(init)
                  : undefined,
            ),
      ),
    );
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    await expect(session.switchProvider()).rejects.toMatchObject({ code: 'deadline_reached' });
    expect(session.getState()).toBe('live');
    expect(a.calls).not.toContain('stop');
    await session.end();
  });
  it('hands the provider a real device when "" chooses the default', async () => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    const settings = vi.spyOn(ConformanceTrack.prototype, 'getSettings');
    settings.mockReturnValue({ deviceId: 'built-in' });
    await session.setMicDevice('');
    expect(a.calls).toContain('mic:built-in');
    settings.mockReturnValue({});
    a.calls.length = 0;
    await session.setMicDevice('');
    await session.setCameraDevice('');
    expect(a.calls.filter((call) => /^(mic|cameraDevice):/.test(call))).toEqual([]);
    settings.mockRestore();
    await session.end();
  });
  it('ignores old provider failures after switching', async () => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    await session.switchProvider();
    a.emit('failure', { provider: 'anam', kind: 'webrtc_failure' });
    expect(session.getActiveProvider()).toBe('tavus');
    expect(fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/failover'))).toHaveLength(
      1,
    );
    await session.end();
  });
  it('reapplies mode and devices to the next provider', async () => {
    const { client: instance, t } = client();
    const session = await instance.connect({ persona: 'coach' });
    await session.setInputMode('push_to_talk');
    await session.setMicEnabled(false);
    await session.setMicDevice('mic-2');
    await session.setCameraDevice('cam-2');
    await session.switchProvider('tavus');
    const failoverRequest = fetcher.mock.calls.find((call) =>
      String(call[0]).endsWith('/failover'),
    )?.[1] as RequestInit | undefined;
    expect(failoverRequest?.body).toContain('"target":"tavus"');
    expect(t.calls).toEqual(
      expect.arrayContaining(['mode:push_to_talk', 'mute:true', 'cameraDevice:cam-2']),
    );
    expect(t.calls).not.toContain('mic:mic-2');
    expect(t.contexts[0]?.micStream.getAudioTracks()[0]?.getSettings().deviceId).toBe('mic-2');
    await session.end();
  });
  it('cancels a pending failover when ending', async () => {
    fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/failover')) return await new Promise<Response>(() => undefined);
      return response(url.endsWith('/sessions') ? anam : undefined);
    });
    const { client: instance } = client();
    const session = await instance.connect({ persona: 'coach' });
    const switching = session.switchProvider();
    await vi.waitFor(() => {
      expect(fetcher.mock.calls.some((call) => String(call[0]).endsWith('/failover'))).toBe(true);
    });
    const ending = session.end();
    await switching;
    await ending;
    expect(session.getState()).toBe('ended');
  });
  it('serializes a switch requested while connecting', async () => {
    let release: (() => void) | undefined;
    const a = new FakeAdapter();
    a.start = async (_credentials, context) => {
      a.contexts.push(context);
      a.calls.push('start');
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    const t = new FakeAdapter();
    const session = await directSession(a, t);
    const connecting = session.connect();
    await vi.waitFor(() => {
      expect(a.calls).toContain('start');
    });
    const switching = session.switchProvider('tavus');
    expect(t.calls).not.toContain('start');
    release?.();
    await connecting;
    await switching;
    expect(a.calls).toContain('stop');
    expect(t.calls).toContain('start');
    await session.end();
  });
  it('cancels a pending connect when ending', async () => {
    const a = new FakeAdapter({ start: 'stall' });
    const session = await directSession(a);
    const connecting = session.connect();
    await vi.waitFor(() => {
      expect(a.calls).toContain('start');
    });
    const ending = session.end();
    await connecting;
    await ending;
    expect(session.getState()).toBe('ended');
    expect(a.calls).toContain('stop');
  });
  it('requests a local preview camera while Anam reports forwarding unsupported', async () => {
    serveFirstGrant({ ...anam, client_config: { ...anam.client_config, camera: 'optional' } });
    const { client: instance, a } = client(new FakeAdapter({ cameraSupported: false }));
    const session = await instance.connect({ persona: 'coach' });
    expect(await session.setCameraEnabled(true)).toEqual({ supported: false });
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ audio: false, video: true });
    expect(a.calls).toContain('camera:false');
    await session.end();
  });
  it('never opens the camera on an attempt whose camera policy is off', async () => {
    const { client: instance, a } = client(new FakeAdapter({ cameraSupported: true }));
    const session = await instance.connect({ persona: 'coach' });
    expect(session.getCameraPolicy()).toBe('off');
    expect(await session.setCameraEnabled(true)).toEqual({ supported: false });
    expect(
      vi
        .mocked(navigator.mediaDevices.getUserMedia)
        .mock.calls.some(([constraints]) => Boolean(constraints?.video)),
    ).toBe(false);
    expect(a.calls).not.toContain('camera:true');
    await session.end();
  });
  it('uses the selected camera for local preview', async () => {
    serveFirstGrant({ ...anam, client_config: { ...anam.client_config, camera: 'optional' } });
    const { client: instance } = client(new FakeAdapter({ cameraSupported: false }));
    const session = await instance.connect({ persona: 'coach' });
    await session.setCameraDevice('cam-2');
    await session.setCameraEnabled(true);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: false,
      video: { deviceId: { exact: 'cam-2' } },
    });
    await session.end();
  });
  it('sets the speaker sink where supported', async () => {
    const container = document.createElement('div');
    const { client: instance } = client();
    const session = await instance.connect({ persona: 'coach', container });
    const video = container.querySelector('video');
    const audio = container.querySelector('audio');
    if (!video || !audio) throw new Error('Media elements missing');
    const sink = vi.fn(() => Promise.resolve());
    Object.defineProperty(video, 'setSinkId', { configurable: true, value: sink });
    Object.defineProperty(audio, 'setSinkId', { configurable: true, value: sink });
    await session.setSpeakerDevice('speaker-1');
    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenCalledWith('speaker-1');
    await session.end();
  });
  it('reports Anam provider session ids to the server', async () => {
    const { client: instance, a } = client();
    const session = await instance.connect({ persona: 'coach' });
    a.emit('providerSessionId', 'anam-sid');
    await vi.waitFor(() => {
      expect(fetcher.mock.calls.some((call) => String(call[0]).endsWith('/provider-session'))).toBe(
        true,
      );
    });
    const report = fetcher.mock.calls.find((call) =>
      String(call[0]).endsWith('/provider-session'),
    )?.[1] as RequestInit | undefined;
    expect(report?.body).toBe(
      JSON.stringify({ provider: 'anam', provider_session_id: 'anam-sid' }),
    );
    await session.end();
  });
  it('rejects malformed server grants before starting a provider', async () => {
    fetcher = vi.fn(() => Promise.resolve(response({ session_id: 'bad', provider: 'anam' })));
    const { client: instance, a } = client();
    await expect(instance.connect({ persona: 'coach' })).rejects.toMatchObject({
      code: 'invalid_grant',
    });
    expect(a.calls).toEqual([]);
  });
  it('removes a device change listener when unsubscribed', () => {
    const { client: instance } = client();
    const callback = vi.fn();
    const off = instance.onDeviceChange(callback);
    expect(navigator.mediaDevices.addEventListener).toHaveBeenCalledWith(
      'devicechange',
      expect.any(Function),
    );
    off();
    expect(navigator.mediaDevices.removeEventListener).toHaveBeenCalledWith(
      'devicechange',
      expect.any(Function),
    );
  });
  it('sends a live heartbeat immediately, then every ten seconds until end', async () => {
    fetcher = vi.fn((url: string) =>
      Promise.resolve(
        response(
          url.endsWith('/sessions')
            ? { ...anam, client_config: { ...anam.client_config, media_stall_ms: 60000 } }
            : undefined,
        ),
      ),
    );
    const { client: instance } = client();
    const session = await instance.connect({ persona: 'coach' });
    const first = fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/heartbeat'));
    expect(first).toHaveLength(1);
    const liveRequest = first[0]?.[1] as RequestInit | undefined;
    expect(JSON.parse(liveRequest?.body as string)).toMatchObject({
      can_rejoin: true,
      live_attempt: 1,
    });
    await vi.advanceTimersByTimeAsync(10000);
    expect(
      fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/heartbeat')),
    ).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10000);
    expect(
      fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/heartbeat')),
    ).toHaveLength(3);
    await session.end();
    await vi.advanceTimersByTimeAsync(30000);
    expect(
      fetcher.mock.calls.filter((call) => String(call[0]).endsWith('/heartbeat')),
    ).toHaveLength(3);
  });
  it('retries a failed heartbeat on the next tick and logs without credentials', async () => {
    let beats = 0;
    fetcher = vi.fn((url: string) =>
      Promise.resolve(
        url.endsWith('/heartbeat') && ++beats === 1
          ? response({}, 503)
          : response(
              url.endsWith('/sessions')
                ? { ...anam, client_config: { ...anam.client_config, media_stall_ms: 60000 } }
                : undefined,
            ),
      ),
    );
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const instance = new PersonaClient({
      baseUrl: '/persona',
      fetch: fetcher as unknown as typeof fetch,
      adapterFactories: { anam: () => new FakeAdapter() },
      logger,
    });
    const session = await instance.connect({ persona: 'coach' });
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.warn).toHaveBeenCalledWith(
      'heartbeat.failed',
      expect.objectContaining({ code: 'server_error' }),
    );
    await vi.advanceTimersByTimeAsync(10000);
    expect(beats).toBe(2);
    await session.end();
    expect(JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls])).not.toContain(
      'short-lived',
    );
  });
});

describe('TranscriptStore', () => {
  it('replaces partials and sorts by sequence', () => {
    const store = new TranscriptStore();
    const turn = {
      id: 'a',
      role: 'assistant' as const,
      text: 'Hel',
      final: false,
      interrupted: false,
      provider: 'tavus' as const,
      seq: 3,
    };
    store.upsert(turn);
    store.upsert({ ...turn, text: 'Hello', seq: 4, final: true });
    store.upsert({ ...turn, id: 'b', text: 'Hi', seq: 2 });
    expect(store.all().map((item) => item.text)).toEqual(['Hi', 'Hello']);
  });
});
