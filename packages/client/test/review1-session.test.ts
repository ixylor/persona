// @vitest-environment jsdom
/**
 * Review 1 high findings, session half: H1 (client token), H7 (mute state passed to every
 * attempt), H8 (fresh stall watchdog per attempt), H9 (permission first, abort, bounded
 * cleanup), H10 (pagehide is terminal), H17 (manual switches), H18 (late media) and M2
 * (transcript order across attempts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonaClient } from '../src/client';
import { FakeAdapter } from '../src/adapters/fake';
import type { SessionGrant } from '../src/api';
import { DeviceManager } from '../src/media';
import { TranscriptStore } from '../src/transcript';
import { ConformanceStream, ConformanceTrack } from './conformance/adapter.conformance';
import { authOf, turnAnswer } from './turn-answer';

const anam: SessionGrant = {
  session_id: 'ps_r1',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  client_token: 'tok-r1',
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
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (cause: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (cause: unknown) => void = () => undefined;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const reply = (value: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: () => Promise.resolve(value) }) as Response;

let fetcher: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
let getUserMedia: ReturnType<typeof vi.fn<() => Promise<MediaStream>>>;
let order: string[];
beforeEach(() => {
  vi.useFakeTimers();
  ConformanceTrack.all.length = 0;
  order = [];
  Object.defineProperty(globalThis, 'MediaStream', {
    configurable: true,
    value: ConformanceStream,
  });
  getUserMedia = vi.fn(() => {
    order.push('getUserMedia');
    return Promise.resolve(
      new ConformanceStream([new ConformanceTrack()]) as unknown as MediaStream,
    );
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: () => Promise.resolve([]),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  fetcher = vi.fn((url: string, init?: RequestInit) => {
    order.push(url.split('/').pop() ?? url);
    return Promise.resolve(
      reply(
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
    );
  });
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
function client(a = new FakeAdapter(), t = new FakeAdapter()): PersonaClient {
  return new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => a, tavus: () => t },
  });
}
const calls = (route: string): Array<[string, RequestInit?]> =>
  fetcher.mock.calls.filter((call) => call[0].endsWith(route));
function stalling(): FakeAdapter {
  return new FakeAdapter({ start: 'stall' });
}

describe('client token (H1)', () => {
  it('sends the failover grant token on calls after a failover', async () => {
    fetcher.mockImplementation((url: string) =>
      Promise.resolve(
        reply(
          url.endsWith('/failover')
            ? { ...tavus, client_token: 'tok-next' }
            : url.endsWith('/sessions')
              ? anam
              : undefined,
        ),
      ),
    );
    const session = await client().connect({ persona: 'coach' });
    await session.switchProvider();
    await session.end();
    expect(authOf(calls('/failover')[0]?.[1])).toBe('Bearer tok-r1');
    expect(authOf(calls('/end')[0]?.[1])).toBe('Bearer tok-next');
  });
});

describe('mute state before the first audio (H7)', () => {
  it('passes the effective mute state to the first and the failover attempt', async () => {
    fetcher.mockImplementation((url: string) =>
      Promise.resolve(
        reply(
          url.endsWith('/sessions')
            ? { ...anam, client_config: { ...anam.client_config, input_mode: 'push_to_talk' } }
            : url.endsWith('/failover')
              ? tavus
              : undefined,
        ),
      ),
    );
    const a = new FakeAdapter();
    const t = new FakeAdapter();
    const session = await client(a, t).connect({ persona: 'coach' });
    expect(a.contexts[0]?.micMuted).toBe(true); // push to talk, not held
    await session.setInputMode('hands_free');
    await session.setMicEnabled(false);
    await session.switchProvider();
    expect(t.contexts[0]?.micMuted).toBe(true); // mic disabled by the user
    await session.end();
  });

  it('passes unmuted when hands free with the mic on', async () => {
    const a = new FakeAdapter();
    const session = await client(a).connect({ persona: 'coach' });
    expect(a.contexts[0]?.micMuted).toBe(false);
    await session.end();
  });
});

describe('stall watchdog per attempt (H8)', () => {
  it('detects a frozen provider after a manual switch', async () => {
    const t = new FakeAdapter();
    const session = await client(new FakeAdapter(), t).connect({ persona: 'coach' });
    await session.switchProvider();
    expect(session.getActiveProvider()).toBe('tavus');
    // The server decides what is left; here it has nothing after the stall.
    fetcher.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/failover')
          ? reply({ detail: { error: 'no_provider_left' } }, 409)
          : reply({ ok: true, rejoin: false }),
      ),
    );
    await vi.advanceTimersByTimeAsync(2000); // no frames from the fallback
    const reasons = calls('/failover').map(
      (call) => (JSON.parse(call[1]?.body as string) as { reason: string }).reason,
    );
    expect(reasons).toEqual(['manual', 'network']);
    expect(t.calls).toContain('stop');
    await session.end();
  });
});

describe('permission first, abort and bounded cleanup (H9)', () => {
  it('acquires the microphone before the server creates a session', async () => {
    const session = await client().connect({ persona: 'coach' });
    expect(order.slice(0, 2)).toEqual(['getUserMedia', 'sessions']);
    await session.end();
  });

  it('rejects an already aborted connect without touching media or the server', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      client().connect({ persona: 'coach', signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('creates nothing and stops late tracks when aborted during the permission prompt', async () => {
    const prompt = deferred<MediaStream>();
    getUserMedia.mockImplementationOnce(() => prompt.promise);
    const controller = new AbortController();
    const connecting = client().connect({ persona: 'coach', signal: controller.signal });
    controller.abort();
    await expect(connecting).rejects.toMatchObject({ code: 'aborted' });
    const late = new ConformanceTrack();
    prompt.resolve(new ConformanceStream([late]) as unknown as MediaStream);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.stopped).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('ends a session that the server creates after the abort', async () => {
    const creating = deferred<Response>();
    fetcher.mockImplementationOnce(() => creating.promise);
    const controller = new AbortController();
    const instance = client();
    const connecting = instance.connect({ persona: 'coach', signal: controller.signal });
    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledOnce();
    });
    controller.abort();
    await expect(connecting).rejects.toMatchObject({ code: 'aborted' });
    expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
    creating.resolve(reply(anam));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('/ps_r1/end')).toHaveLength(1);
    expect(authOf(calls('/end')[0]?.[1])).toBe('Bearer tok-r1');
  });

  it('logs when the post-abort cleanup of a late session fails', async () => {
    const creating = deferred<Response>();
    fetcher.mockImplementationOnce(() => creating.promise);
    fetcher.mockImplementationOnce(() => Promise.reject(new TypeError('offline')));
    const warn = vi.fn();
    const instance = new PersonaClient({
      baseUrl: '/persona',
      fetch: fetcher as unknown as typeof fetch,
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    const controller = new AbortController();
    const connecting = instance.connect({ persona: 'coach', signal: controller.signal });
    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledOnce();
    });
    controller.abort();
    await expect(connecting).rejects.toMatchObject({ code: 'aborted' });
    creating.resolve(reply(anam));
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('session.abort_cleanup_failed', { code: 'network_error' });
  });

  it('reports a media failure during an abortable connect without creating a session', async () => {
    getUserMedia.mockRejectedValueOnce(new Error('device lost'));
    const controller = new AbortController();
    await expect(
      client().connect({ persona: 'coach', signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'media_error' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('logs, and still reports the connect error, when cleanup after a failed connect fails', async () => {
    fetcher.mockImplementation((url: string) =>
      url.endsWith('/sessions')
        ? Promise.resolve(reply(anam))
        : Promise.reject(new TypeError('offline')),
    );
    const warn = vi.fn();
    const instance = new PersonaClient({
      baseUrl: '/persona',
      fetch: fetcher as unknown as typeof fetch,
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    await expect(
      instance.connect({
        persona: 'coach',
        onSession: () => instance.releaseMicrophone(),
      }),
    ).rejects.toMatchObject({ code: 'microphone_not_ready' });
    expect(warn).toHaveBeenCalledWith('session.connect_cleanup_failed', {
      session_id: 'ps_r1',
      code: 'network_error',
    });
  });

  it('logs a failed end after aborting a connecting session', async () => {
    const a = stalling();
    fetcher.mockImplementation((url: string) =>
      url.endsWith('/sessions')
        ? Promise.resolve(reply(anam))
        : Promise.reject(new TypeError('offline')),
    );
    const warn = vi.fn();
    const instance = new PersonaClient({
      baseUrl: '/persona',
      fetch: fetcher as unknown as typeof fetch,
      adapterFactories: { anam: () => a },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    const controller = new AbortController();
    const connecting = instance.connect({ persona: 'coach', signal: controller.signal });
    await vi.waitFor(() => {
      expect(a.calls).toContain('start');
    });
    controller.abort();
    await expect(connecting).rejects.toMatchObject({ code: 'aborted' });
    expect(warn).toHaveBeenCalledWith('session.abort_cleanup_failed', {
      session_id: 'ps_r1',
      code: 'network_error',
    });
  });

  it('ends the session and stops the provider when aborted while connecting', async () => {
    const a = stalling();
    const controller = new AbortController();
    const connecting = client(a).connect({ persona: 'coach', signal: controller.signal });
    await vi.waitFor(() => {
      expect(a.calls).toContain('start');
    });
    controller.abort();
    await expect(connecting).rejects.toMatchObject({ code: 'aborted' });
    expect(a.calls).toContain('stop');
    expect(calls('/end')).toHaveLength(1);
    expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  });

  it('releases the microphone at once and bounds a hanging server end', async () => {
    const session = await client().connect({ persona: 'coach' });
    fetcher.mockImplementation(() => new Promise<Response>(() => undefined));
    const ending = session.end();
    const outcome = ending.then(
      () => 'resolved',
      (error: unknown) => (error as { code: string }).code,
    );
    expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toBe('end_timeout');
    expect(session.getState()).toBe('ended');
  });

  it('fails over when applying controls to a started provider hangs', async () => {
    const a = new FakeAdapter();
    a.setInputMode = () => new Promise<void>(() => undefined);
    const t = new FakeAdapter();
    const connecting = client(a, t).connect({ persona: 'coach' });
    await vi.advanceTimersByTimeAsync(5000);
    const session = await connecting;
    expect(session.getActiveProvider()).toBe('tavus');
    expect(a.calls).toContain('stop');
    await session.end();
  });

  it('releases a late microphone when the user cancels browser pre-flight', async () => {
    const prompt = deferred<MediaStream>();
    getUserMedia.mockImplementationOnce(() => prompt.promise);
    const instance = client();

    const preparing = instance.prepareMicrophone();
    instance.releaseMicrophone();

    await expect(preparing).rejects.toMatchObject({ code: 'aborted' });
    const late = new ConformanceTrack();
    prompt.resolve(new ConformanceStream([late]) as unknown as MediaStream);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.stopped).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('pagehide is terminal (H10)', () => {
  it('invalidates an in-flight start and schedules nothing more', async () => {
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => true });
    const a = stalling();
    const connecting = client(a).connect({ persona: 'coach' });
    await vi.waitFor(() => {
      expect(a.calls).toContain('start');
    });
    window.dispatchEvent(new Event('pagehide'));
    const session = await connecting;
    expect(session.getState()).toBe('ended');
    expect(a.calls).toContain('stop');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls('/heartbeat')).toHaveLength(0);
    expect(calls('/failover')).toHaveLength(0);
    expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  });
});

describe('manual switches (H17)', () => {
  it('coalesces concurrent switch requests into one switch', async () => {
    const t = new FakeAdapter();
    const session = await client(new FakeAdapter(), t).connect({ persona: 'coach' });
    const first = session.switchProvider();
    const second = session.switchProvider();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(calls('/failover')).toHaveLength(1);
    expect(session.getState()).toBe('live');
    expect(t.calls).not.toContain('stop');
    await session.end();
  });

  it.each([
    ['an unavailable target', 'tavus' as const, 'provider_unavailable'],
    ['the active provider', 'anam' as const, 'provider_unavailable'],
    ['no target with nothing left', undefined, 'no_provider_left'],
  ])('rejects %s without tearing down the working provider', async (_label, target, code) => {
    fetcher.mockImplementation((url: string) =>
      Promise.resolve(reply(url.endsWith('/sessions') ? { ...anam, remaining: [] } : undefined)),
    );
    const a = new FakeAdapter();
    const session = await client(a).connect({ persona: 'coach' });
    await expect(session.switchProvider(target)).rejects.toMatchObject({ code });
    expect(a.calls).not.toContain('stop');
    expect(session.getState()).toBe('live');
    expect(calls('/failover')).toHaveLength(0);
    await session.end();
  });

  it('allows a new switch once the previous one finished', async () => {
    const session = await client().connect({ persona: 'coach' });
    await session.switchProvider();
    fetcher.mockImplementation((url: string) =>
      Promise.resolve(reply(url.endsWith('/failover') ? anam : undefined)),
    );
    await session.switchProvider();
    expect(session.getActiveProvider()).toBe('anam');
    expect(calls('/failover')).toHaveLength(2);
    await session.end();
  });

  it('does nothing for a switch requested after end', async () => {
    const session = await client().connect({ persona: 'coach' });
    await session.end();
    await session.switchProvider();
    expect(calls('/failover')).toHaveLength(0);
  });
});

describe('late media acquisitions (H18)', () => {
  it.each([
    [
      'requestPermissions',
      (devices: DeviceManager) => devices.requestPermissions({ audio: true, video: false }),
    ],
    ['requestCamera', (devices: DeviceManager) => devices.requestCamera()],
    ['setMicDevice', (devices: DeviceManager) => devices.setMicDevice('mic-2')],
  ])('stops tracks from %s that resolve after stop()', async (_label, acquire) => {
    const prompt = deferred<MediaStream>();
    getUserMedia.mockImplementationOnce(() => prompt.promise);
    const devices = new DeviceManager();
    const pending = acquire(devices);
    devices.stop();
    const late = new ConformanceTrack();
    prompt.resolve(new ConformanceStream([late]) as unknown as MediaStream);
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    expect(late.stopped).toBe(true);
    expect(devices.getStream()).toBeUndefined();
  });
});

describe('transcript order across attempts (M2)', () => {
  it('never sorts a later provider turn before an earlier attempt', () => {
    const store = new TranscriptStore();
    const base = { role: 'assistant' as const, final: true, interrupted: false };
    store.upsert({ ...base, id: 'anam:1', text: 'first', provider: 'anam' }, 1);
    store.upsert({ ...base, id: 'tavus:2', text: 'third', provider: 'tavus', seq: 5 }, 2);
    store.upsert({ ...base, id: 'tavus:1', text: 'second', provider: 'tavus', seq: 1 }, 2);
    store.upsert({ ...base, id: 'anam:1', text: 'first, revised', provider: 'anam' }, 1);
    expect(store.all().map((turn) => turn.text)).toEqual(['first, revised', 'second', 'third']);
  });

  it('orders session transcripts by attempt through a failover', async () => {
    const a = new FakeAdapter();
    const t = new FakeAdapter();
    const session = await client(a, t).connect({ persona: 'coach' });
    a.emit('transcript', {
      id: 'anam:1',
      role: 'user',
      text: 'hello',
      final: true,
      interrupted: false,
      provider: 'anam',
    });
    await session.switchProvider();
    t.emit('transcript', {
      id: 'tavus:1',
      role: 'assistant',
      text: 'hi',
      final: true,
      interrupted: false,
      provider: 'tavus',
      seq: 1,
    });
    expect(session.getTranscript().map((turn) => turn.text)).toEqual(['hello', 'hi']);
    await session.end();
  });
});

it('ignores a replaced adapter after its stop times out but still registers a late provider ID', async () => {
  const old = new FakeAdapter();
  const replacement = new FakeAdapter();
  const instance = client(old, replacement);
  const session = await instance.connect({ persona: 'coach' });
  const stop = old.stop.bind(old);
  const delayed = deferred<undefined>();
  old.stop = () => delayed.promise.then(stop);
  const switching = session.switchProvider('tavus');
  await vi.advanceTimersByTimeAsync(3000);
  await switching;
  const speaking = vi.fn();
  session.on('speaking', speaking);
  old.emit('transcript', {
    id: 'late',
    role: 'assistant',
    text: 'stale',
    final: true,
    interrupted: false,
    provider: 'anam',
  });
  old.emit('speaking', { role: 'assistant', speaking: true });
  old.emit('autoplayBlocked', undefined);
  old.emit('providerSessionId', 'late-provider-id');
  expect(session.getState()).toBe('live');
  expect(session.getTranscript()).toEqual([]);
  expect(speaking).not.toHaveBeenCalled();
  expect(calls('/provider-session')).toHaveLength(1);
  delayed.resolve(undefined);
  await delayed.promise;
  await session.end();
});
