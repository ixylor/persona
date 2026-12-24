// @vitest-environment jsdom
/** Camera sharing state, late camera requests, and controls used while a session is ending. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DailyEventObject } from '@daily-co/daily-js';
import { FakeAdapter } from '../src/adapters/fake';
import { TavusAdapter } from '../src/adapters/tavus';
import type { SessionGrant } from '../src/api';
import { PersonaClient } from '../src/client';
import { DeviceManager } from '../src/media';
import type { PersonaSession } from '../src/session';
import {
  conformanceContext,
  ConformanceStream,
  ConformanceTrack,
} from './conformance/adapter.conformance';
import { createDailySdkMock } from './contract/sdk-mocks';
import { turnAnswer } from './turn-answer';

const grant: SessionGrant = {
  session_id: 'ps_privacy',
  persona: 'coach',
  provider: 'tavus',
  attempt: 1,
  remaining: ['anam'],
  client_token: 'session-token-fixture',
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
    camera: 'optional',
  },
};
class SharingAdapter extends FakeAdapter {
  report: (shared: boolean) => void = () => undefined;
  onCameraSharing(callback: (shared: boolean) => void): () => void {
    this.report = callback;
    return () => {
      this.report = () => undefined;
    };
  }
}
let cameraRequests: ((track: ConformanceTrack) => void)[];
let holdCamera: boolean;
let session: PersonaSession | undefined;
let failover: () => Promise<Response>;

beforeEach(() => {
  vi.useFakeTimers();
  ConformanceTrack.all.length = 0;
  cameraRequests = [];
  holdCamera = false;
  session = undefined;
  failover = () => Promise.reject(new Error('unexpected failover'));
  Object.defineProperty(globalThis, 'MediaStream', {
    configurable: true,
    value: ConformanceStream,
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: (constraints: MediaStreamConstraints) => {
        const stream = (track: ConformanceTrack): MediaStream =>
          new ConformanceStream([track]) as unknown as MediaStream;
        if (!constraints.video) return Promise.resolve(stream(new ConformanceTrack('audio')));
        if (!holdCamera) return Promise.resolve(stream(new ConformanceTrack('video')));
        return new Promise<MediaStream>((resolve) => {
          cameraRequests.push((track) => {
            resolve(stream(track));
          });
        });
      },
      enumerateDevices: () => Promise.resolve([]),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
});
afterEach(async () => {
  if (session && session.getState() !== 'ended') await session.end();
  expect(vi.getTimerCount()).toBe(0);
  expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  vi.useRealTimers();
});

async function connect(adapter: FakeAdapter, next = new FakeAdapter()): Promise<PersonaSession> {
  const client = new PersonaClient({
    baseUrl: '/persona',
    adapterFactories: { tavus: () => adapter, anam: () => next },
    fetch: (url, init) => {
      const path = url instanceof Request ? url.url : url.toString();
      if (path.endsWith('/failover')) return failover();
      if (path.endsWith('/sessions'))
        return Promise.resolve(new Response(JSON.stringify(grant), { status: 200 }));
      if (path.endsWith('/turn'))
        return Promise.resolve(new Response(JSON.stringify(turnAnswer(init)), { status: 200 }));
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  });
  session = await client.connect({ persona: 'coach' });
  return session;
}

describe('camera privacy', () => {
  it('reports sharing only while the camera is on and the provider sends it', async () => {
    const adapter = new SharingAdapter();
    const current = await connect(adapter);
    const seen: boolean[] = [];
    current.onCameraSharing((shared) => seen.push(shared));
    adapter.report(true); // the user has not turned the camera on
    expect(current.isCameraShared()).toBe(false);
    await current.setCameraEnabled(true);
    adapter.report(true);
    adapter.report(true);
    expect(current.isCameraShared()).toBe(true);
    await current.setCameraEnabled(false);
    expect(current.isCameraShared()).toBe(false);
    expect(seen).toEqual([true, false]);
  });

  it('keeps the camera off when permission arrives after Camera Off', async () => {
    const adapter = new FakeAdapter();
    const current = await connect(adapter);
    holdCamera = true;
    const enabling = current.setCameraEnabled(true).catch((error: unknown) => error);
    await current.setCameraEnabled(false);
    const late = new ConformanceTrack('video');
    cameraRequests[0]?.(late);
    await enabling;
    expect(late.stopped).toBe(true);
    expect(current.isCameraEnabled()).toBe(false);
    expect(adapter.calls).not.toContain('camera:true');
  });

  it('opens no camera after the session ended', async () => {
    const current = await connect(new FakeAdapter());
    await current.end();
    await expect(current.setCameraEnabled(true)).resolves.toEqual({ supported: false });
    expect(ConformanceTrack.all.filter((track) => track.kind === 'video')).toHaveLength(0);
  });

  it('gives provider adapters no camera track', async () => {
    const devices = new DeviceManager();
    await devices.requestPermissions({ audio: true, video: false });
    await devices.requestCamera();
    const copy = devices.clone();
    expect(copy.getVideoTracks()).toHaveLength(0);
    copy.getTracks().forEach((track) => {
      track.stop();
    });
    devices.stop();
  });
});

describe('controls while a session changes', () => {
  it('asks for a gesture when playback is blocked during a live call', async () => {
    const adapter = new FakeAdapter();
    const current = await connect(adapter);
    adapter.events.emit('autoplayBlocked', undefined);
    expect(current.getState()).toBe('needs_user_gesture');
  });

  it('ends cleanly while the server is still answering a manual switch', async () => {
    let answer: (response: Response) => void = () => undefined;
    failover = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const adapter = new FakeAdapter();
    const next = new FakeAdapter();
    const current = await connect(adapter, next);
    const switching = current.switchProvider('anam');
    await vi.advanceTimersByTimeAsync(0);
    const ending = current.end();
    answer(
      new Response(
        JSON.stringify({
          ...grant,
          provider: 'anam',
          attempt: 2,
          credentials: { type: 'anam', session_token: 'short-lived' },
        }),
      ),
    );
    await Promise.all([switching, ending]);
    expect(current.getState()).toBe('ended');
    expect(next.calls).not.toContain('start');
  });

  it('does not reopen the microphone when a mode change finishes after End', async () => {
    const adapter = new FakeAdapter();
    const current = await connect(adapter);
    const changing = current.setInputMode('push_to_talk');
    await current.end();
    await changing;
    expect(adapter.calls).not.toContain('mode:push_to_talk');
  });
});

describe('Tavus camera reports', () => {
  it('follows the local video track and discards it when the camera is turned off', async () => {
    const sdk = createDailySdkMock();
    const setLocalVideo = vi.spyOn(sdk.call, 'setLocalVideo');
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    const media = conformanceContext();
    media.context.cameraToProvider = true;
    const seen: boolean[] = [];
    adapter.onCameraSharing((shared) => seen.push(shared));
    const starting = adapter.start(grant.credentials, media.context);
    await vi.advanceTimersByTimeAsync(0);
    sdk.emit('track-started', {
      participant: { user_id: 'tavus-replica', tracks: { video: {} } },
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    media.fireFrame();
    await starting;
    const local = (state: string): unknown => ({
      local: true,
      user_id: 'me',
      tracks: { video: { state, track: { readyState: 'live', enabled: true } } },
    });
    sdk.emit('participant-updated', {
      participant: local('playable'),
    } as DailyEventObject<'participant-updated'>);
    sdk.emit('participant-updated', {
      participant: local('off'),
    } as DailyEventObject<'participant-updated'>);
    sdk.emit('track-started', {
      participant: local('playable'),
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    sdk.emit('track-stopped', {
      participant: local('off'),
      type: 'video',
    } as DailyEventObject<'track-stopped'>);
    adapter.setCameraEnabled(false);
    expect(seen).toEqual([true, false, true, false]);
    expect(setLocalVideo).toHaveBeenLastCalledWith(false, { discardTrack: true });
    setLocalVideo.mockImplementation(() => {
      throw new Error('call already gone');
    });
    await adapter.stop(); // a failing camera call never blocks leaving the room
    expect(sdk.destroyed).toBe(true);
    media.context.videoEl.remove();
  });
});
