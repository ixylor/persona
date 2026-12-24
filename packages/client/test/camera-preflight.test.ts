// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeAdapter, PersonaClient } from '../src';
import type { BrainMode, CameraPolicy, SessionGrant } from '../src';
import grantSchema from '../../../contracts/session-grant.json';
import { validateGrant } from '../src/api';
import { ConformanceStream, ConformanceTrack } from './conformance/adapter.conformance';
import { turnAnswer } from './turn-answer';

const base: SessionGrant = {
  session_id: 'ps_' + 'c'.repeat(26),
  persona: 'coach',
  provider: 'tavus',
  attempt: 1,
  remaining: ['anam'],
  client_token: 'c'.repeat(43),
  max_session_seconds: 900,
  deadline_at: '2026-01-01T00:15:00Z',
  credentials: {
    type: 'tavus',
    conversation_id: 'c1',
    room_url: 'https://tavus.daily.co/c1',
    meeting_token: 'short-lived',
  },
  client_config: {
    start_timeout_ms: 1000,
    media_stall_ms: 60000,
    input_mode: 'hands_free',
    camera_to_provider: true,
    ptt: {},
  },
};
function grantWith(config: Partial<SessionGrant['client_config']>): SessionGrant {
  return { ...base, client_config: { ...base.client_config, ...config } };
}
const response = (value: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: () => Promise.resolve(value) }) as Response;
let fetcher: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
let getUserMedia: ReturnType<
  typeof vi.fn<(options: MediaStreamConstraints) => Promise<MediaStream>>
>;
let adapter: FakeAdapter;
function stream(options: MediaStreamConstraints): MediaStream {
  const tracks: ConformanceTrack[] = [];
  if (options.audio) tracks.push(new ConformanceTrack('audio'));
  if (options.video) tracks.push(new ConformanceTrack('video'));
  return new ConformanceStream(tracks) as unknown as MediaStream;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('MediaStream', ConformanceStream);
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  ConformanceTrack.all.length = 0;
  getUserMedia = vi.fn(async (options: MediaStreamConstraints) => stream(options));
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: vi.fn(() => Promise.resolve([])),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  fetcher = vi.fn((url: string, init?: RequestInit) =>
    Promise.resolve(response(url.endsWith('/turn') ? turnAnswer(init) : undefined, 204)),
  );
  adapter = new FakeAdapter();
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function client(): PersonaClient {
  return new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { tavus: () => adapter, anam: () => new FakeAdapter() },
  });
}
const videoTracks = (): ConformanceTrack[] =>
  ConformanceTrack.all.filter((track) => track.kind === 'video');
const endCalls = (): unknown[] =>
  fetcher.mock.calls.filter(([url]) => url.endsWith('/end')).map(([url]) => url);
function refuseCamera(name: string): void {
  getUserMedia.mockImplementation(async (options: MediaStreamConstraints) => {
    if (options.video) throw new DOMException('camera', name);
    return stream(options);
  });
}

describe('grant camera and brain settings', () => {
  it('accepts grants from older servers without camera or brain mode', () => {
    expect(validateGrant(base).client_config.camera).toBeUndefined();
  });

  it.each([
    ['brain_mode', 'hosted'],
    ['brain_mode', 1],
    ['camera', 'on'],
    ['camera', true],
  ])('rejects a grant whose %s is %j', (field, value) => {
    expect(() => validateGrant(grantWith({ [field]: value }))).toThrow(
      expect.objectContaining({ code: 'invalid_grant' }) as Error,
    );
  });

  it.each([
    [true, 'optional'],
    [false, 'off'],
  ] as const)(
    'derives the camera policy from camera_to_provider=%s on older grants',
    async (forwarded, policy) => {
      const instance = client();
      await instance.prepareMicrophone();
      const session = await instance.connect({
        grant: grantWith({ camera_to_provider: forwarded }),
      });
      expect(session.getCameraPolicy()).toBe(policy);
      expect(session.getBrainMode()).toBe('sdk');
      await session.end();
    },
  );
});

describe('camera pre-flight', () => {
  it('opens no session when a required camera is refused', async () => {
    refuseCamera('NotAllowedError');
    const instance = client();
    const createSession = vi.fn(async () => grantWith({ camera: 'required' }));

    await expect(instance.connect({ createSession, camera: 'required' })).rejects.toMatchObject({
      code: 'camera_permission_denied',
    });

    expect(createSession).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(adapter.calls).not.toContain('start');
    expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  });

  it.each([
    ['NotFoundError', 'camera_not_found'],
    ['OverconstrainedError', 'camera_not_found'],
    ['NotReadableError', 'camera_in_use'],
  ])('reports a %s camera as %s', async (name, code) => {
    refuseCamera(name);
    await expect(client().prepareCamera()).rejects.toMatchObject({ code });
  });

  it('reports an unsupported browser as media_unsupported', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
    await expect(client().prepareCamera()).rejects.toMatchObject({ code: 'media_unsupported' });
  });

  it('reports a camera that opened without a live track as camera_not_found', async () => {
    getUserMedia.mockImplementation(
      async () => new ConformanceStream([]) as unknown as MediaStream,
    );
    await expect(client().prepareCamera()).rejects.toMatchObject({ code: 'camera_not_found' });
  });

  it('rejects an already cancelled camera pre-flight without opening the camera', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(client().prepareCamera({ signal: controller.signal })).rejects.toMatchObject({
      code: 'aborted',
    });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('reuses a prepared camera and opens a newly selected one', async () => {
    const instance = client();
    await instance.prepareCamera();
    await instance.prepareCamera();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    await instance.prepareCamera({ deviceId: 'cam-2' });
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: false,
      video: { deviceId: { exact: 'cam-2' } },
    });
    instance.releaseCamera();
    expect(videoTracks().every((track) => track.stopped)).toBe(true);
  });

  it('prepares the required camera before creating the session and starts with it', async () => {
    const instance = client();
    const createSession = vi.fn(async () => grantWith({ camera: 'required' }));

    const session = await instance.connect({ createSession, camera: 'required' });

    expect(getUserMedia).toHaveBeenCalledWith({ audio: false, video: true });
    expect(getUserMedia).toHaveBeenCalledBefore(createSession);
    expect(adapter.contexts[0]).toMatchObject({ cameraEnabled: true, cameraToProvider: true });
    expect(adapter.calls).toContain('camera:true');
    expect(session.isCameraEnabled()).toBe(true);
    await session.end();
    expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  });

  it('ends a grant that requires a camera when none was prepared', async () => {
    const instance = client();
    await instance.prepareMicrophone();

    await expect(
      instance.connect({ grant: grantWith({ camera: 'required' }) }),
    ).rejects.toMatchObject({ code: 'camera_not_ready' });

    expect(adapter.calls).not.toContain('start');
    expect(endCalls()).toEqual([`/persona/sessions/${base.session_id}/end`]);
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe(
      `Bearer ${base.client_token}`,
    );
    expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  });

  it('uses a prepared camera on an optional attempt', async () => {
    const instance = client();
    await instance.prepareMicrophone();
    await instance.prepareCamera();

    const session = await instance.connect({ grant: grantWith({ camera: 'optional' }) });

    expect(adapter.contexts[0]?.cameraEnabled).toBe(true);
    await session.end();
  });

  it('starts an optional attempt without a camera and lets the user enable it later', async () => {
    const instance = client();
    await instance.prepareMicrophone();

    const session = await instance.connect({ grant: grantWith({ camera: 'optional' }) });

    expect(adapter.contexts[0]?.cameraEnabled).toBe(false);
    expect(getUserMedia).not.toHaveBeenCalledWith(expect.objectContaining({ video: true }));
    expect(await session.setCameraEnabled(true)).toEqual({ supported: true });
    expect(adapter.calls).toContain('camera:true');
    await session.end();
  });

  it('never requests or sends video on an attempt whose camera is off', async () => {
    const instance = client();
    await instance.prepareMicrophone();
    await instance.prepareCamera();
    getUserMedia.mockClear();

    const session = await instance.connect({ grant: grantWith({ camera: 'off' }) });

    expect(videoTracks().every((track) => track.stopped)).toBe(true);
    expect(adapter.contexts[0]).toMatchObject({ cameraEnabled: false, cameraToProvider: false });
    expect(await session.setCameraEnabled(true)).toEqual({ supported: false });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(adapter.calls).not.toContain('camera:true');
    await session.end();
  });

  it('stops the camera when failover moves to an attempt without one', async () => {
    const fallback = new FakeAdapter();
    const withFallback = new PersonaClient({
      baseUrl: '/persona',
      fetch: fetcher as unknown as typeof fetch,
      adapterFactories: { tavus: () => adapter, anam: () => fallback },
    });
    fetcher.mockImplementation((url: string, init?: RequestInit) =>
      Promise.resolve(
        url.endsWith('/failover')
          ? response({
              ...grantWith({ camera: 'off', camera_to_provider: false }),
              provider: 'anam',
              attempt: 2,
              remaining: [],
              credentials: { type: 'anam', session_token: 'short-lived' },
            })
          : response(url.endsWith('/turn') ? turnAnswer(init) : undefined, 204),
      ),
    );
    await withFallback.prepareMicrophone();
    await withFallback.prepareCamera();
    const session = await withFallback.connect({ grant: grantWith({ camera: 'optional' }) });

    await session.switchProvider();

    expect(session.getCameraPolicy()).toBe('off');
    expect(session.isCameraEnabled()).toBe(false);
    expect(videoTracks().every((track) => track.stopped)).toBe(true);
    expect(fallback.contexts[0]).toMatchObject({ cameraEnabled: false, cameraToProvider: false });
    await session.end();
  });
});

describe('concurrent connects', () => {
  it('shares an in-flight connect with a later call that creates its own session', async () => {
    const instance = client();
    const createSession = vi.fn(async () => grantWith({}));
    const first = instance.connect({ createSession });
    expect(instance.connect({ createSession })).toBe(first);
    await (await first).end();
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid grant offered while another connect is in flight', async () => {
    const instance = client();
    const first = instance.connect({ createSession: async () => grantWith({}) });
    await expect(instance.connect({ grant: {} })).rejects.toMatchObject({
      code: 'invalid_grant',
    });
    await (await first).end();
  });
});

describe('grant contract', () => {
  const config = grantSchema.$defs._ClientConfig.properties;

  it.each(config.brain_mode.enum)('accepts the contract brain mode %s', (value) => {
    expect(
      validateGrant(grantWith({ brain_mode: value as BrainMode })).client_config,
    ).toMatchObject({ brain_mode: value });
  });

  it.each(config.camera.enum)('accepts the contract camera policy %s', (value) => {
    expect(validateGrant(grantWith({ camera: value as CameraPolicy })).client_config).toMatchObject(
      {
        camera: value,
      },
    );
  });
});
