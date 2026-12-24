// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonaClient } from '../src/client';
import { createLogger } from '../src/logger';
import { TranscriptStore } from '../src/transcript';
import { ConformanceStream, ConformanceTrack } from './conformance/adapter.conformance';

beforeEach(() => {
  vi.useFakeTimers();
  ConformanceTrack.all.length = 0;
  Object.defineProperty(globalThis, 'MediaStream', {
    configurable: true,
    value: ConformanceStream,
  });
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('PersonaClient media convenience methods', () => {
  it('exposes devices, permission requests, preview, and device-change subscriptions', async () => {
    const video = new ConformanceTrack('video');
    const stream = new ConformanceStream([
      new ConformanceTrack('audio'),
      video,
    ]) as unknown as MediaStream;
    let change: (() => void) | undefined;
    const remove = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: () => Promise.resolve([{ deviceId: 'mic-1' }]),
        getUserMedia: () => Promise.resolve(stream),
        addEventListener: (_name: string, callback: () => void) => {
          change = callback;
        },
        removeEventListener: remove,
      },
    });
    const instance = new PersonaClient({ baseUrl: '/persona/' });
    expect(await instance.listDevices()).toEqual([{ deviceId: 'mic-1' }]);
    expect(await instance.requestPermissions({ audio: true, video: true })).toEqual({
      audio: 'granted',
      video: 'granted',
    });
    const preview = instance.getPreviewStream();
    expect(preview?.getVideoTracks()).toHaveLength(1);
    const called = vi.fn();
    const off = instance.onDeviceChange(called);
    change?.();
    expect(called).toHaveBeenCalledOnce();
    off();
    expect(remove).toHaveBeenCalledOnce();
    preview?.getTracks().forEach((track) => {
      track.stop();
    });
    instance.devices.stop();
  });
  it('creates no server session when media setup throws', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: () => Promise.reject(new Error('device lost')) },
    });
    const grant = {
      session_id: 'ps_1',
      persona: 'coach',
      provider: 'anam',
      attempt: 1,
      remaining: [],
      credentials: { type: 'anam', session_token: 'short-lived' },
      client_config: {
        start_timeout_ms: 1000,
        media_stall_ms: 1000,
        input_mode: 'hands_free',
        camera_to_provider: false,
      },
    };
    const request = vi.fn((url: string) =>
      Promise.resolve({
        ok: true,
        status: url.endsWith('/end') ? 204 : 200,
        json: () => Promise.resolve(grant),
      } as Response),
    );
    const instance = new PersonaClient({
      baseUrl: '/persona',
      fetch: request as unknown as typeof fetch,
    });
    await expect(instance.connect({ persona: 'coach' })).rejects.toMatchObject({
      code: 'media_error',
    });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('structured logger', () => {
  it('emits only warnings and errors by default', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logger = createLogger();
    logger.debug('debug');
    logger.info('info');
    logger.warn('warn');
    logger.error('error');
    expect(debug).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[ixylor-persona]', 'warn', undefined);
    expect(error).toHaveBeenCalledWith('[ixylor-persona]', 'error', undefined);
  });
  it('enables debug and info output with a prefix', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = createLogger(true);
    logger.debug('event', { session_id: 'ps_1' });
    logger.info('state.changed', { state: 'live' });
    expect(debug).toHaveBeenCalledWith('[ixylor-persona]', 'event', { session_id: 'ps_1' });
    expect(info).toHaveBeenCalledWith('[ixylor-persona]', 'state.changed', { state: 'live' });
  });
});

describe('TranscriptStore merge rules', () => {
  const partial = {
    id: 'one',
    role: 'assistant' as const,
    text: 'hel',
    final: false,
    interrupted: false,
    provider: 'tavus' as const,
    seq: 2,
  };
  it('ignores repeated content and never downgrades a final turn', () => {
    const store = new TranscriptStore();
    expect(store.upsert(partial)).toBe(true);
    expect(store.upsert(partial)).toBe(false);
    expect(store.upsert({ ...partial, text: 'hello', final: true, seq: 3 })).toBe(true);
    expect(store.upsert({ ...partial, text: 'hel again', final: false, seq: 4 })).toBe(false);
    expect(store.all()).toMatchObject([{ text: 'hello', final: true }]);
  });
  it('rejects an older sequence and keeps unsequenced turns in insertion order', () => {
    const store = new TranscriptStore();
    expect(store.upsert({ ...partial, seq: 5 })).toBe(true);
    expect(store.upsert({ ...partial, seq: 4, text: 'older' })).toBe(false);
    expect(store.upsert({ ...partial, id: 'two', seq: undefined, text: 'later' })).toBe(true);
    expect(store.all().map((turn) => turn.text)).toEqual(['hel', 'later']);
  });
  it('permits a corrected final turn and preserves interruption', () => {
    const store = new TranscriptStore();
    store.upsert({ ...partial, final: true, text: 'long answer' });
    expect(
      store.upsert({ ...partial, final: true, text: 'short answer', interrupted: true, seq: 4 }),
    ).toBe(true);
    expect(store.all()[0]).toMatchObject({ text: 'short answer', interrupted: true });
  });
});

it('retains both final turns when a provider reuses its local id after switching back', () => {
  const store = new TranscriptStore();
  store.upsert(
    {
      id: 'same',
      role: 'assistant',
      text: 'first',
      final: true,
      interrupted: false,
      provider: 'anam',
    },
    1,
  );
  store.upsert(
    {
      id: 'same',
      role: 'assistant',
      text: 'later',
      final: true,
      interrupted: false,
      provider: 'anam',
    },
    3,
  );
  expect(store.all().map(({ id, text }) => [id, text])).toEqual([
    ['same', 'first'],
    ['same', 'later'],
  ]);
});
