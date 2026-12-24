// @vitest-environment jsdom
/**
 * Review 1 blockers B3/B4: stopping an adapter must cancel an in-flight start, and the
 * Anam session id must reach the session (and so the server) even when learned late.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DailyEventObject } from '@daily-co/daily-js';
import { AnamEvent } from '@anam-ai/js-sdk';
import { AnamAdapter } from '../src/adapters/anam';
import { TavusAdapter } from '../src/adapters/tavus';
import { conformanceContext, ConformanceTrack } from './conformance/adapter.conformance';
import { createAnamSdkMock, createDailySdkMock } from './contract/sdk-mocks';

const anamCredentials = { type: 'anam' as const, session_token: 'short-lived' };
const tavusCredentials = {
  type: 'tavus' as const,
  conversation_id: 'c1',
  room_url: 'https://tavus.daily.co/c1',
  meeting_token: 'short-lived',
};

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  ConformanceTrack.all.length = 0;
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('Anam start cancellation', () => {
  it('starts nothing when stopped while the SDK module is loading', async () => {
    const sdk = createAnamSdkMock();
    const createClient = vi.fn(() => sdk.client);
    const load = deferred<typeof import('@anam-ai/js-sdk')>();
    const adapter = new AnamAdapter(() => load.promise);
    const media = conformanceContext();
    const starting = adapter.start(anamCredentials, media.context);
    await adapter.stop();
    load.resolve({ createClient } as unknown as typeof import('@anam-ai/js-sdk'));
    await expect(starting).rejects.toThrow('stopped');
    expect(createClient).not.toHaveBeenCalled();
  });

  it('tears down a session created during stop and still reports its id', async () => {
    const sdk = createAnamSdkMock();
    const streaming = deferred<undefined>();
    const stopStreaming = vi.spyOn(sdk.client, 'stopStreaming');
    sdk.client.streamToVideoElement = () => streaming.promise;
    const adapter = new AnamAdapter(() =>
      Promise.resolve({
        createClient: () => sdk.client,
      } as unknown as typeof import('@anam-ai/js-sdk')),
    );
    const ids: string[] = [];
    adapter.events.on('providerSessionId', (id) => ids.push(id));
    const media = conformanceContext();
    const starting = adapter.start(anamCredentials, media.context);
    for (let step = 0; step < 5; step++) await Promise.resolve();
    await adapter.stop();
    sdk.setSessionId('engine-session-1'); // engine session created after stop() was called
    streaming.resolve(undefined);
    await expect(starting).rejects.toThrow('stopped during start');
    expect(ids).toEqual(['engine-session-1']);
    expect(stopStreaming.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('reports the session id as soon as the SDK knows it, before SESSION_READY', async () => {
    const sdk = createAnamSdkMock();
    const streaming = deferred<undefined>();
    sdk.client.streamToVideoElement = () => streaming.promise;
    const adapter = new AnamAdapter(() =>
      Promise.resolve({
        createClient: () => sdk.client,
      } as unknown as typeof import('@anam-ai/js-sdk')),
    );
    const ids: string[] = [];
    adapter.events.on('providerSessionId', (id) => ids.push(id));
    const starting = adapter.start(anamCredentials, conformanceContext().context);
    for (let step = 0; step < 5; step++) await Promise.resolve();
    sdk.setSessionId('engine-session-2');
    await vi.advanceTimersByTimeAsync(150);
    expect(ids).toEqual(['engine-session-2']);
    sdk.emit(AnamEvent.SESSION_READY, 'engine-session-2');
    expect(ids).toEqual(['engine-session-2']); // reported once
    streaming.resolve(undefined);
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    await adapter.stop();
  });

  it('reports the id of a session whose start failed after the engine session existed', async () => {
    const sdk = createAnamSdkMock();
    sdk.client.streamToVideoElement = () => {
      sdk.setSessionId('engine-session-3');
      return Promise.reject(new Error('signalling failed'));
    };
    const adapter = new AnamAdapter(() =>
      Promise.resolve({
        createClient: () => sdk.client,
      } as unknown as typeof import('@anam-ai/js-sdk')),
    );
    const ids: string[] = [];
    adapter.events.on('providerSessionId', (id) => ids.push(id));
    await expect(adapter.start(anamCredentials, conformanceContext().context)).rejects.toThrow(
      'signalling failed',
    );
    expect(ids).toEqual(['engine-session-3']);
    await adapter.stop();
  });
});

describe('Tavus start cancellation', () => {
  function setupTavus() {
    const sdk = createDailySdkMock();
    const media = conformanceContext();
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    return { sdk, media, adapter };
  }
  function replicaVideo(sdk: ReturnType<typeof createDailySdkMock>) {
    sdk.emit('track-started', {
      participant: { user_id: 'tavus-replica', tracks: { video: {} } },
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
  }
  it('sets the selected camera and effective mute before a pending Daily join', async () => {
    const { sdk, media, adapter } = setupTavus();
    const joining = deferred<undefined>();
    sdk.call.join = () => joining.promise;
    media.context.devices.camera = 'selected';
    media.context.micMuted = true;
    const starting = adapter.start(tavusCredentials, media.context);
    await vi.advanceTimersByTimeAsync(0);
    const initial = sdk.options;
    await adapter.stop();
    joining.resolve(undefined);
    await expect(starting).rejects.toThrow('stopped during start');
    media.context.videoEl.remove();
    expect(initial).toMatchObject({
      videoSource: 'selected',
      startVideoOff: true,
      startAudioOff: true,
    });
  });
  it('keeps one video watcher and ignores replacement tracks during delayed leave', async () => {
    const { sdk, media, adapter } = setupTavus();
    const originalLeave = sdk.call.leave;
    const leave = deferred<undefined>();
    sdk.call.leave = () => leave.promise.then(originalLeave);
    const started = adapter.start(tavusCredentials, media.context);
    await vi.advanceTimersByTimeAsync(0);
    replicaVideo(sdk);
    replicaVideo(sdk);
    const watchers = media.frameCallbackCount();
    media.fireFrame();
    await started;
    const stopped = adapter.stop();
    replicaVideo(sdk);
    const duringLeave = media.frameCallbackCount();
    leave.resolve(undefined);
    await stopped;
    media.context.videoEl.remove();
    expect(watchers).toBe(1);
    expect(duringLeave).toBe(0);
    expect(sdk.listenerCount()).toBe(0);
    expect(sdk.destroyed).toBe(true);
  });

  it('joins nothing when stopped while the Daily module is loading', async () => {
    const sdk = createDailySdkMock();
    const join = vi.spyOn(sdk.call, 'join');
    const load = deferred<typeof import('@daily-co/daily-js')>();
    const adapter = new TavusAdapter(() => load.promise);
    const starting = adapter.start(tavusCredentials, conformanceContext().context);
    await adapter.stop();
    load.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js'));
    await expect(starting).rejects.toThrow('stopped');
    expect(join).not.toHaveBeenCalled();
  });

  it('does not report success when stopped during join', async () => {
    const sdk = createDailySdkMock();
    const joining = deferred<undefined>();
    sdk.call.join = () => joining.promise;
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    const starting = adapter.start(tavusCredentials, conformanceContext().context);
    for (let step = 0; step < 5; step++) await Promise.resolve();
    await adapter.stop();
    joining.resolve(undefined);
    await expect(starting).rejects.toThrow('stopped during start');
    expect(sdk.destroyed).toBe(true);
  });
});
