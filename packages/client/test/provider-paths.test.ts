// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnamEvent, ConnectionClosedCode, MessageRole } from '@anam-ai/js-sdk';
import type { DailyEventObject } from '@daily-co/daily-js';
import { AnamAdapter } from '../src/adapters/anam';
import { TavusAdapter } from '../src/adapters/tavus';
import type { ClientAdapter } from '../src/adapters/types';
import {
  conformanceContext,
  ConformanceStream,
  ConformanceTrack,
} from './conformance/adapter.conformance';
import { createAnamSdkMock, createDailySdkMock } from './contract/sdk-mocks';

const anamCredentials = { type: 'anam' as const, session_token: 'short-lived' };
const tavusCredentials = {
  type: 'tavus' as const,
  conversation_id: 'c1',
  room_url: 'https://tavus.daily.co/c1',
  meeting_token: 'short-lived',
};
let adapters: ClientAdapter[];
beforeEach(() => {
  vi.useFakeTimers();
  adapters = [];
  ConformanceTrack.all.length = 0;
});
afterEach(async () => {
  for (const adapter of adapters) await adapter.stop();
  expect(vi.getTimerCount()).toBe(0);
  expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  vi.useRealTimers();
});
async function listenersReady(count: () => number): Promise<void> {
  for (let step = 0; step < 12 && count() === 0; step++) await Promise.resolve();
  expect(count()).toBeGreaterThan(0);
}

describe('Anam SDK event paths', () => {
  it('treats a normal provider close as a latched nonfailure', async () => {
    const sdk = createAnamSdkMock();
    const media = conformanceContext();
    const adapter = new AnamAdapter(() =>
      Promise.resolve({
        createClient: () => sdk.client,
      } as unknown as typeof import('@anam-ai/js-sdk')),
    );
    adapters.push(adapter);
    const failures: string[] = [];
    adapter.events.on('failure', (signal) => {
      failures.push(signal.kind);
    });
    const starting = adapter.start(anamCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    sdk.emit(AnamEvent.CONNECTION_CLOSED, ConnectionClosedCode.NORMAL);
    sdk.emit(AnamEvent.CONNECTION_CLOSED, ConnectionClosedCode.WEBRTC_FAILURE);
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    expect(failures).toEqual([]);
    await adapter.stop();
    media.context.videoEl.remove();
  });
  it('rejects mismatched credentials and a module load failure', async () => {
    const media = conformanceContext();
    const adapter = new AnamAdapter(() => Promise.reject(new Error('chunk unavailable')));
    adapters.push(adapter);
    await expect(adapter.start(tavusCredentials, media.context)).rejects.toThrow(
      'Wrong credentials',
    );
    await expect(adapter.start(anamCredentials, media.context)).rejects.toThrow(
      'chunk unavailable',
    );
    media.context.micStream.getTracks().forEach((track) => {
      track.stop();
    });
    media.context.videoEl.remove();
  });
  it('maps permission, session, speaking, transcript, and close events', async () => {
    const sdk = createAnamSdkMock();
    const media = conformanceContext();
    const adapter = new AnamAdapter(() =>
      Promise.resolve({
        createClient: () => sdk.client,
      } as unknown as typeof import('@anam-ai/js-sdk')),
    );
    adapters.push(adapter);
    const failures: string[] = [];
    const ids: string[] = [];
    const speaking: boolean[] = [];
    const turns: string[] = [];
    adapter.events.on('failure', (event) => {
      failures.push(event.kind);
    });
    adapter.events.on('providerSessionId', (id) => {
      ids.push(id);
    });
    adapter.events.on('speaking', (event) => {
      speaking.push(event.speaking);
    });
    adapter.events.on('transcript', (turn) => {
      turns.push(turn.text);
    });
    const starting = adapter.start(anamCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    sdk.emit(AnamEvent.MIC_PERMISSION_DENIED, 'denied');
    sdk.emit(AnamEvent.SESSION_READY, 'anam-1');
    sdk.emit(AnamEvent.USER_SPEECH_STARTED, 'corr');
    sdk.emit(AnamEvent.USER_SPEECH_ENDED, 'corr');
    sdk.emit(AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED, {
      id: 'persona::1',
      role: MessageRole.PERSONA,
      content: 'hel',
      endOfSpeech: false,
      interrupted: false,
    });
    sdk.emit(AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED, {
      id: 'persona::1',
      role: MessageRole.PERSONA,
      content: 'lo',
      endOfSpeech: true,
      interrupted: false,
    });
    sdk.emit(AnamEvent.CONNECTION_CLOSED, ConnectionClosedCode.WEBRTC_FAILURE);
    sdk.emit(
      AnamEvent.CONNECTION_CLOSED,
      ConnectionClosedCode.SIGNALLING_CLIENT_CONNECTION_FAILURE,
    );
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    adapter.setMicMuted(false);
    adapter.setInputMode('push_to_talk');
    expect(adapter.setCameraEnabled()).toEqual({ supported: false });
    adapter.setCameraDevice();
    expect(failures).toEqual(['mic_permission_denied', ConnectionClosedCode.WEBRTC_FAILURE]);
    expect(ids).toEqual(['anam-1']);
    expect(speaking).toEqual([true, false, true, false]);
    expect(turns).toEqual(['hel', 'hello']);
    expect(sdk.muted).toBe(false);
    await adapter.stop();
    sdk.emit(AnamEvent.CONNECTION_CLOSED, ConnectionClosedCode.WEBRTC_FAILURE);
    expect(failures).toHaveLength(2);
    media.context.videoEl.remove();
  });
  it('falls back to timeupdate and exposes autoplay recovery when play is blocked', async () => {
    const sdk = createAnamSdkMock();
    const media = conformanceContext();
    Reflect.deleteProperty(media.context.videoEl, 'requestVideoFrameCallback');
    Reflect.deleteProperty(media.context.videoEl, 'cancelVideoFrameCallback');
    media.context.videoEl.play = () =>
      Promise.reject(new DOMException('blocked', 'NotAllowedError'));
    const adapter = new AnamAdapter(() =>
      Promise.resolve({
        createClient: () => sdk.client,
      } as unknown as typeof import('@anam-ai/js-sdk')),
    );
    adapters.push(adapter);
    let blocked = 0;
    let frames = 0;
    adapter.events.on('autoplayBlocked', () => {
      blocked++;
    });
    adapter.events.on('videoFrame', () => {
      frames++;
    });
    const starting = adapter.start(anamCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    sdk.emit(AnamEvent.VIDEO_STREAM_STARTED, media.context.micStream);
    media.context.videoEl.srcObject = media.context.micStream; // the SDK attaches right after
    await starting;
    media.context.videoEl.cancelVideoFrameCallback(999);
    media.context.videoEl.dispatchEvent(new Event('timeupdate'));
    expect(blocked).toBe(1);
    expect(frames).toBe(1);
    await adapter.stop();
    expect(
      Object.prototype.hasOwnProperty.call(media.context.videoEl, 'requestVideoFrameCallback'),
    ).toBe(false);
    media.context.videoEl.remove();
  });
});

describe('Daily event paths', () => {
  it('handles transcript identifiers, interruption fallbacks, and camera routing', async () => {
    const sdk = createDailySdkMock();
    const video = vi.spyOn(sdk.call, 'setLocalVideo');
    const devices = vi.spyOn(sdk.call, 'setInputDevicesAsync');
    const media = conformanceContext();
    media.context.cameraToProvider = true;
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    adapters.push(adapter);
    const turns: Array<{ id: string; text: string; interrupted: boolean; seq?: number }> = [];
    adapter.events.on('transcript', (turn) => {
      turns.push(turn);
    });
    const starting = adapter.start(tavusCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    sdk.emit('track-started', {
      participant: { user_id: 'tavus-replica', tracks: { video: {} } },
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    media.fireFrame();
    await starting;
    const send = (data: unknown): void => {
      sdk.emit('app-message', { data } as DailyEventObject<'app-message'>);
    };
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.started_speaking',
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance',
      inference_id: 'final-only',
      properties: { role: 'pal', speech: 'final', is_interrupted: true },
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance.streaming',
      seq: 9,
      properties: { role: 'user', speech: 'part', final: true },
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance',
      properties: { role: 'user', speech: 'no id' },
    });
    expect(turns).toMatchObject([
      { id: 'tavus:final-only:assistant', text: 'final', interrupted: true },
      { id: 'tavus:9:user', text: 'part', seq: 9 },
      { id: 'tavus:undefined:user', text: 'no id' },
    ]);
    expect(adapter.setCameraEnabled(true)).toEqual({ supported: true });
    await adapter.setCameraDevice('camera-2');
    expect(video).toHaveBeenCalledWith(true);
    expect(devices).toHaveBeenCalledWith({ videoDeviceId: 'camera-2' });
    await adapter.stop();
    media.context.videoEl.remove();
  });
  it('shows no line for an utterance without words', async () => {
    const sdk = createDailySdkMock();
    const media = conformanceContext();
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    adapters.push(adapter);
    const lines: string[] = [];
    let noise = 0;
    adapter.events.on('transcript', (turn) => lines.push(`${turn.role}: ${turn.text}`));
    adapter.events.on('noise', () => noise++);
    const starting = adapter.start(tavusCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    sdk.emit('track-started', {
      participant: { user_id: 'tavus-replica', tracks: { video: {} } },
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    media.fireFrame();
    await starting;
    const say = (type: string, id: string, properties: object) =>
      sdk.emit('app-message', {
        data: {
          message_type: 'conversation',
          conversation_id: 'c1',
          event_type: type,
          inference_id: id,
          properties,
        },
      } as DailyEventObject<'app-message'>);
    say('conversation.utterance', 'a', { role: 'pal', speech: ' ' });
    say('conversation.utterance.streaming', 'b', { role: 'pal', speech: 'Hello' });
    say('conversation.utterance', 'b', { role: 'pal', speech: '' });
    say('conversation.utterance', 'c', { role: 'user', speech: '' });
    expect(lines).toEqual(['assistant: Hello', 'assistant: Hello']);
    expect(noise).toBe(1);
    await adapter.stop();
    media.context.videoEl.remove();
  });
  it('filters unrelated tracks and messages, normalizes roles, and bounds transcript dedupe memory', async () => {
    const sdk = createDailySdkMock();
    const media = conformanceContext();
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    adapters.push(adapter);
    const turns: Array<{ role: string; text: string; final: boolean }> = [];
    const speaking: string[] = [];
    const failures: string[] = [];
    adapter.events.on('transcript', (turn) => {
      turns.push(turn);
    });
    adapter.events.on('speaking', (event) => {
      speaking.push(`${event.role}:${event.speaking}`);
    });
    adapter.events.on('failure', (event) => {
      failures.push(event.kind);
    });
    const starting = adapter.start(tavusCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    sdk.emit('track-started', {
      participant: { user_id: 'human' },
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    sdk.emit('track-started', {
      participant: { user_id: 'tavus-replica', tracks: {} },
      type: 'data',
      track: {},
    } as unknown as DailyEventObject<'track-started'>);
    sdk.emit('participant-left', {
      participant: { user_id: 'human' },
    } as DailyEventObject<'participant-left'>);
    sdk.emit('track-started', {
      participant: { user_id: 'tavus-replica', tracks: { video: {} } },
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    media.fireFrame();
    await starting;
    const send = (data: unknown): void => {
      sdk.emit('app-message', { data } as DailyEventObject<'app-message'>);
    };
    send('invalid');
    send({ message_type: 'conversation', conversation_id: 'c1', event_type: 5 });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance',
      properties: null,
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance',
      properties: { role: 'unknown', speech: 'skip' },
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance',
      properties: { role: 'user', speech: 42 },
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.replica.started_speaking',
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.user.stopped_speaking',
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.started_speaking',
      properties: { role: 'pal' },
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance.streaming',
      turn_idx: 3,
      seq: 1,
      properties: { role: 'pal', speech: 'hel', final: false },
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance.streaming',
      turn_idx: 3,
      seq: 2,
      properties: { role: 'replica', speech: 'hel', final: false },
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance',
      turn_idx: 3,
      seq: 3,
      properties: { role: 'pal', speech: 'hello', interrupted: true },
    });
    send({
      message_type: 'conversation',
      conversation_id: 'c1',
      event_type: 'conversation.utterance',
      turn_idx: 3,
      seq: 4,
      properties: { role: 'replica', speech: 'hello', interrupted: true },
    });
    expect(turns.map((turn) => ({ role: turn.role, text: turn.text, final: turn.final }))).toEqual([
      { role: 'assistant', text: 'hel', final: false },
      { role: 'assistant', text: 'hel', final: true },
    ]);
    // R10: the pal alias of a speaking state already reported is not emitted twice.
    expect(speaking).toEqual(['assistant:true', 'user:false']);
    for (let index = 0; index < 1001; index++)
      send({
        message_type: 'conversation',
        conversation_id: 'c1',
        event_type: 'conversation.utterance.streaming',
        inference_id: `many-${index}`,
        seq: index + 10,
        properties: { role: 'pal', speech: 'part', final: false },
      });
    expect((adapter as unknown as { seen: Set<string> }).seen.size).toBeLessThanOrEqual(1000);
    expect(
      (adapter as unknown as { streamed: Map<string, string> }).streamed.size,
    ).toBeLessThanOrEqual(1000);
    sdk.call.leave = () => {
      sdk.emit('left-meeting', {} as DailyEventObject<'left-meeting'>);
      return Promise.resolve();
    };
    await adapter.stop();
    expect(failures).toEqual([]);
    media.context.videoEl.remove();
  });
  it('rejects mismatched credentials and a module load failure', async () => {
    const media = conformanceContext();
    const adapter = new TavusAdapter(() => Promise.reject(new Error('chunk unavailable')));
    adapters.push(adapter);
    await expect(adapter.start(anamCredentials, media.context)).rejects.toThrow(
      'Wrong credentials',
    );
    await expect(adapter.start(tavusCredentials, media.context)).rejects.toThrow(
      'chunk unavailable',
    );
    media.context.micStream.getTracks().forEach((track) => {
      track.stop();
    });
    media.context.videoEl.remove();
  });
  it.each(['audio', 'video'] as const)(
    'logs a non-autoplay %s failure and waits for a video frame',
    async (type) => {
      const sdk = createDailySdkMock();
      const media = conformanceContext();
      // Frames arrive through timeupdate in this test.
      Reflect.deleteProperty(media.context.videoEl, 'requestVideoFrameCallback');
      const element = type === 'audio' ? media.context.audioEl : media.context.videoEl;
      element.play = () => Promise.reject(new DOMException('source changed', 'AbortError'));
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const adapter = new TavusAdapter(
        () =>
          Promise.resolve({
            default: sdk.factory,
          } as unknown as typeof import('@daily-co/daily-js')),
        logger,
      );
      adapters.push(adapter);
      const blocked = vi.fn();
      const started = vi.fn();
      adapter.events.on('autoplayBlocked', blocked);
      const starting = adapter.start(tavusCredentials, media.context).then(started);
      await listenersReady(sdk.listenerCount);
      const replica = { user_id: 'tavus-replica-1', tracks: { audio: {}, video: {} } };
      sdk.emit('track-started', {
        participant: replica,
        type,
        track: {},
      } as DailyEventObject<'track-started'>);
      await vi.advanceTimersByTimeAsync(0);
      const beforeFrame = started.mock.calls.length;
      if (type === 'audio')
        sdk.emit('track-started', {
          participant: replica,
          type: 'video',
          track: {},
        } as DailyEventObject<'track-started'>);
      media.context.videoEl.dispatchEvent(new Event('timeupdate'));
      await starting;
      media.context.videoEl.remove();

      expect(blocked).not.toHaveBeenCalled();
      expect(beforeFrame).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith('tavus.playback_failed', {
        media: type,
        error_class: 'AbortError',
      });
    },
  );

  it('attaches audio and emits autoplay blocked for rejected playback', async () => {
    const sdk = createDailySdkMock();
    const media = conformanceContext();
    media.context.videoEl.play = () =>
      Promise.reject(new DOMException('blocked', 'NotAllowedError'));
    media.context.audioEl.play = () =>
      Promise.reject(new DOMException('blocked', 'NotAllowedError'));
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    adapters.push(adapter);
    let blocked = 0;
    adapter.events.on('autoplayBlocked', () => {
      blocked++;
    });
    const starting = adapter.start(tavusCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    const replica = {
      user_id: 'tavus-replica-1',
      session_id: 'r1',
      tracks: { video: { persistentTrack: {} }, audio: {} },
    };
    sdk.emit('track-started', {
      participant: replica,
      type: 'audio',
      track: {},
    } as DailyEventObject<'track-started'>);
    sdk.emit('track-started', {
      participant: replica,
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    await starting;
    expect(blocked).toBe(2);
    expect(media.context.audioEl.srcObject).toBeInstanceOf(ConformanceStream);
    await adapter.stop();
    media.context.videoEl.remove();
  });
  it('normalizes speaking, left-meeting, user transcripts, and malformed messages', async () => {
    const sdk = createDailySdkMock();
    const media = conformanceContext();
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    adapters.push(adapter);
    const failures: string[] = [];
    const speaking: string[] = [];
    const turns: string[] = [];
    adapter.events.on('failure', (signal) => {
      failures.push(signal.kind);
    });
    adapter.events.on('speaking', (event) => {
      speaking.push(`${event.role}:${event.speaking}`);
    });
    adapter.events.on('transcript', (turn) => {
      turns.push(turn.text);
    });
    const starting = adapter.start(tavusCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    sdk.emit('track-started', {
      participant: { user_id: 'tavus-replica', tracks: { video: {} } },
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    media.fireFrame();
    await starting;
    sdk.emit('app-message', { data: null } as DailyEventObject<'app-message'>);
    sdk.emit('app-message', { data: { message_type: 'other' } } as DailyEventObject<'app-message'>);
    sdk.emit('app-message', {
      data: {
        message_type: 'conversation',
        conversation_id: 'c1',
        event_type: 'conversation.started_speaking',
        properties: { role: 'user' },
      },
    } as DailyEventObject<'app-message'>);
    sdk.emit('app-message', {
      data: {
        message_type: 'conversation',
        conversation_id: 'c1',
        event_type: 'conversation.replica.stopped_speaking',
      },
    } as DailyEventObject<'app-message'>);
    sdk.emit('app-message', {
      data: {
        message_type: 'conversation',
        conversation_id: 'c1',
        event_type: 'conversation.utterance',
        inference_id: 'u1',
        seq: 1,
        properties: { role: 'user', speech: 'hello' },
      },
    } as DailyEventObject<'app-message'>);
    sdk.emit('app-message', {
      data: {
        message_type: 'conversation',
        conversation_id: 'c1',
        event_type: 'conversation.left',
        properties: { role: 'pal' },
      },
    } as DailyEventObject<'app-message'>);
    sdk.emit('left-meeting', {} as DailyEventObject<'left-meeting'>);
    expect(speaking).toEqual(['user:true', 'assistant:false']);
    expect(turns).toEqual(['hello']);
    expect(failures).toEqual(['replica_left', 'left_meeting']);
    await adapter.stop();
    sdk.emit('left-meeting', {} as DailyEventObject<'left-meeting'>);
    expect(failures).toHaveLength(2);
    media.context.videoEl.remove();
  });

  it('distinguishes a Daily refusal from transport loss and reports network quality', async () => {
    const sdk = createDailySdkMock();
    const media = conformanceContext();
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    adapters.push(adapter);
    const quality = vi.fn();
    const failure = vi.fn();
    adapter.events.on('networkQuality', quality);
    adapter.events.on('failure', failure);
    const starting = adapter.start(tavusCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    sdk.emit('track-started', {
      participant: { user_id: 'tavus-replica', tracks: { video: {} } },
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    media.fireFrame();
    await starting;
    for (const networkState of ['unknown', 'warning', 'bad', 'good'] as const) {
      sdk.emit('network-quality-change', {
        networkState,
      } as DailyEventObject<'network-quality-change'>);
    }
    expect(quality.mock.calls).toEqual([['weak'], ['weak'], ['good']]);
    for (const type of ['connection-error', 'meeting-full']) {
      sdk.emit('error', { errorMsg: type, error: { type } } as DailyEventObject<'error'>);
    }
    expect(failure).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ kind: 'daily_error', transport: true }),
    );
    expect(failure).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ kind: 'daily_error', transport: false }),
    );
  });
  it('destroys the call when leave fails during stop', async () => {
    const sdk = createDailySdkMock();
    const media = conformanceContext();
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
    );
    adapters.push(adapter);
    const starting = adapter.start(tavusCredentials, media.context);
    await listenersReady(sdk.listenerCount);
    sdk.emit('track-started', {
      participant: { user_id: 'tavus-replica', tracks: { video: {} } },
      type: 'video',
      track: {},
    } as DailyEventObject<'track-started'>);
    media.fireFrame();
    await starting;
    sdk.call.leave = () => Promise.reject(new Error('leave failed'));
    await expect(adapter.stop()).rejects.toThrow('leave failed');
    expect(sdk.destroyed).toBe(true);
    media.context.videoEl.remove();
  });
});
