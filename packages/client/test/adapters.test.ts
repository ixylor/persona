// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { AnamAdapter } from '../src/adapters/anam';
import { TavusAdapter } from '../src/adapters/tavus';
import type { AdapterContext } from '../src/adapters/types';

class TestStream {
  clone(): TestStream {
    return new TestStream();
  }
  getTracks(): Array<{ stop: () => void }> {
    return [];
  }
  getAudioTracks(): Array<{ stop: () => void }> {
    return [{ stop: () => undefined }];
  }
}
function context(): AdapterContext {
  Object.defineProperty(globalThis, 'MediaStream', { configurable: true, value: TestStream });
  const videoEl = document.createElement('video');
  videoEl.id = 'avatar';
  videoEl.play = vi.fn(() => Promise.resolve());
  document.body.append(videoEl);
  const audioEl = document.createElement('audio');
  audioEl.play = vi.fn(() => Promise.resolve());
  return {
    videoEl,
    audioEl,
    micStream: new TestStream() as unknown as MediaStream,
    inputMode: 'hands_free',
    micMuted: false,
    cameraEnabled: false,
    cameraToProvider: false,
    devices: {},
  };
}

describe('AnamAdapter', () => {
  it('registers events, appends persona chunks, reports session id, and latches close', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let activeId: string | null = null;
    const emit = (event: string, ...args: unknown[]): void => {
      if (event === 'SESSION_READY' && typeof args[0] === 'string') activeId = args[0];
      listeners.get(event)?.forEach((callback) => {
        callback(...args);
      });
    };
    const client = {
      addListener: vi.fn((event: string, callback: (...args: unknown[]) => void) =>
        listeners.set(event, [...(listeners.get(event) ?? []), callback]),
      ),
      removeListener: vi.fn((event: string, callback: (...args: unknown[]) => void) =>
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((item) => item !== callback),
        ),
      ),
      streamToVideoElement: vi.fn(() => {
        emit('VIDEO_PLAY_STARTED');
        return Promise.resolve();
      }),
      stopStreaming: vi.fn(() => {
        emit('CONNECTION_CLOSED', 'CONNECTION_CLOSED_CODE_NORMAL');
        return Promise.resolve();
      }),
      muteInputAudio: vi.fn(),
      unmuteInputAudio: vi.fn(),
      changeAudioInputDevice: vi.fn(),
      interruptPersona: vi.fn(),
      getActiveSessionId: vi.fn(() => activeId),
    };
    const adapter = new AnamAdapter(() =>
      Promise.resolve({
        createClient: vi.fn(() => client),
      } as unknown as typeof import('@anam-ai/js-sdk')),
    );
    const turns: Array<{ text: string; role: string; interrupted: boolean; final: boolean }> = [];
    const failures: string[] = [];
    const ids: string[] = [];
    adapter.events.on('transcript', (turn) => turns.push(turn));
    adapter.events.on('failure', (failure) => failures.push(failure.kind));
    adapter.events.on('providerSessionId', (id) => ids.push(id));
    await adapter.start({ type: 'anam', session_token: 'token' }, context());
    emit('SESSION_READY', 'a-session');
    emit('MESSAGE_STREAM_EVENT_RECEIVED', {
      id: 'persona::1',
      role: 'persona',
      content: 'Hello',
      endOfSpeech: false,
      interrupted: false,
    });
    emit('MESSAGE_STREAM_EVENT_RECEIVED', {
      id: 'persona::1',
      role: 'persona',
      content: ' world',
      endOfSpeech: true,
      interrupted: true,
    });
    expect((adapter as unknown as { chunks: Map<string, string> }).chunks.size).toBe(0);
    emit('MESSAGE_STREAM_EVENT_RECEIVED', {
      id: 'user::2',
      role: 'user',
      content: '**Inaudible** Yes',
      endOfSpeech: true,
      interrupted: false,
    });
    emit('MESSAGE_STREAM_EVENT_RECEIVED', {
      id: 'user::3',
      role: 'user',
      content: '**Inaudible**',
      endOfSpeech: true,
      interrupted: false,
    });
    emit('CONNECTION_CLOSED', 'CONNECTION_CLOSED_CODE_WEBRTC_FAILURE');
    emit('CONNECTION_CLOSED', 'CONNECTION_CLOSED_CODE_WEBRTC_FAILURE');
    expect(turns.map((turn) => turn.text)).toEqual(['Hello', 'Hello world', 'Yes']);
    expect(turns[1]).toMatchObject({ role: 'assistant', final: true, interrupted: true });
    expect(turns[2]).toMatchObject({ role: 'user', final: true });
    expect(ids).toEqual(['a-session']);
    expect(failures).toHaveLength(1);
    expect(client.streamToVideoElement).toHaveBeenCalledWith('avatar', expect.any(TestStream));
    await adapter.stop();
    expect(failures).toHaveLength(1);
  });
});

describe('TavusAdapter', () => {
  it('attaches replica tracks and deduplicates pal transcript', async () => {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const emit = (event: string, value: unknown): void => {
      listeners.get(event)?.forEach((callback) => {
        callback(value);
      });
    };
    const call = {
      on: vi.fn((event: string, callback: (value: unknown) => void) =>
        listeners.set(event, [...(listeners.get(event) ?? []), callback]),
      ),
      join: vi.fn(() => {
        emit('track-started', {
          participant: {
            user_id: 'tavus-replica-1',
            session_id: 'r1',
            tracks: { video: { persistentTrack: {} } },
          },
          type: 'video',
          track: {},
        });
        queueMicrotask(() => {
          ctx.videoEl.dispatchEvent(new Event('timeupdate'));
        });
        return Promise.resolve();
      }),
      leave: vi.fn(() => Promise.resolve()),
      destroy: vi.fn(() => Promise.resolve()),
      sendAppMessage: vi.fn(),
      participants: () => ({ local: { session_id: 'me' } }),
      setLocalAudio: vi.fn(),
      setLocalVideo: vi.fn(),
      setInputDevicesAsync: vi.fn(() => Promise.resolve()),
    };
    const daily = { getCallInstance: () => undefined, createCallObject: vi.fn(() => call) };
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: daily } as unknown as typeof import('@daily-co/daily-js')),
    );
    const ctx = context();
    const turns: string[] = [];
    const failures: string[] = [];
    adapter.events.on('transcript', (turn) => turns.push(turn.text));
    adapter.events.on('failure', (failure) => failures.push(failure.kind));
    await adapter.start(
      {
        type: 'tavus',
        conversation_id: 'c1',
        room_url: 'https://tavus.daily.co/c1',
        meeting_token: 'token',
      },
      ctx,
    );
    const base = {
      message_type: 'conversation',
      conversation_id: 'c1',
      inference_id: 'i1',
      seq: 2,
      event_type: 'conversation.utterance',
      properties: { role: 'pal', speech: 'Hello' },
    };
    emit('app-message', {
      data: {
        ...base,
        seq: 1,
        event_type: 'conversation.utterance.streaming',
        properties: { role: 'pal', speech: 'Hel', final: false },
      },
    });
    emit('app-message', { data: base });
    emit('app-message', {
      data: { ...base, seq: 3, properties: { role: 'replica', speech: 'Hello' } },
    });
    emit('app-message', {
      data: {
        ...base,
        inference_id: 'i2',
        seq: 3,
        event_type: 'conversation.utterance.streaming',
        properties: { role: 'pal', speech: 'Actually', final: false },
      },
    });
    emit('app-message', {
      data: {
        ...base,
        inference_id: 'i2',
        seq: 4,
        properties: { role: 'pal', speech: 'Actually much longer', interrupted: true },
      },
    });
    emit('participant-left', { participant: { user_id: 'tavus-replica-1' } });
    expect(turns).toEqual(['Hel', 'Hello', 'Actually', 'Actually']);
    expect(failures).toEqual(['replica_left']);
    emit('error', { errorMsg: 'fatal' });
    expect(failures).toEqual(['replica_left', 'daily_error']);
    adapter.setInputMode('push_to_talk');
    expect(call.sendAppMessage).toHaveBeenCalledWith(
      {
        message_type: 'conversation',
        event_type: 'conversation.sensitivity',
        conversation_id: 'c1',
        properties: { participant_pause_sensitivity: 'high' },
      },
      '*',
    );
    adapter.setInputMode('hands_free');
    adapter.setInputMode('hands_free');
    expect(call.sendAppMessage).toHaveBeenCalledTimes(2);
    expect(call.sendAppMessage).toHaveBeenLastCalledWith(
      {
        message_type: 'conversation',
        event_type: 'conversation.sensitivity',
        conversation_id: 'c1',
        properties: { participant_pause_sensitivity: 'auto' },
      },
      '*',
    );
    expect(adapter.setCameraEnabled(true)).toEqual({ supported: false });
    expect(call.setLocalVideo).not.toHaveBeenCalled();
    await adapter.stop();
    expect(call.leave).toHaveBeenCalledOnce();
    expect(call.destroy).toHaveBeenCalledOnce();
  });
});

describe('words of the application', () => {
  it('need a started provider', async () => {
    await expect(new AnamAdapter().say('hello')).rejects.toThrow('Anam client is not started');
    expect(() => {
      new TavusAdapter().say('hello');
    }).toThrow('Tavus call is not started');
  });
});

describe('provider user messages', () => {
  it('refuses a user message before the Anam client exists', () => {
    expect(() => {
      new AnamAdapter().sendUserMessage('hello');
    }).toThrow('Anam client is not started');
  });
  it('refuses a user message before the Daily call exists', () => {
    expect(() => {
      new TavusAdapter().sendUserMessage('hello');
    }).toThrow('Tavus call is not started');
  });
});
