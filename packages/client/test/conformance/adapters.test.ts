// @vitest-environment jsdom
import { AnamEvent, ConnectionClosedCode, MessageRole } from '@anam-ai/js-sdk';
import type { DailyEventObject } from '@daily-co/daily-js';
import { AnamAdapter } from '../../src/adapters/anam';
import { TavusAdapter } from '../../src/adapters/tavus';
import { FakeAdapter } from '../../src/adapters/fake';
import { expect } from 'vitest';
import { adapterConformance, conformanceContext } from './adapter.conformance';
import { createAnamSdkMock, createDailySdkMock } from '../contract/sdk-mocks';

adapterConformance('anam', () => {
  const sdk = createAnamSdkMock();
  const media = conformanceContext();
  const adapter = new AnamAdapter(() =>
    Promise.resolve({
      createClient: () => sdk.client,
    } as unknown as typeof import('@anam-ai/js-sdk')),
  );
  return {
    adapter,
    credentials: { type: 'anam', session_token: 'short-lived' },
    context: media.context,
    manualFrame: true,
    expectedProvider: 'anam',
    firstFrame: () => {
      sdk.emit(AnamEvent.DATA_CHANNEL_OPEN);
      media.fireFrame();
      sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    },
    fail: () => {
      sdk.emit(AnamEvent.CONNECTION_CLOSED, ConnectionClosedCode.WEBRTC_FAILURE);
    },
    transcript: () => {
      sdk.emit(AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED, {
        id: 'persona::1',
        role: MessageRole.PERSONA,
        content: 'hello',
        endOfSpeech: true,
        interrupted: false,
      });
    },
    listenerCount: sdk.listenerCount,
    frameCallbackCount: media.frameCallbackCount,
    verifyControls: () => {
      if (!sdk.muted || sdk.device !== 'mic-2' || sdk.interrupted !== 1)
        throw new Error('Anam controls were not applied');
    },
    verifyUserMessages: (texts) => {
      if (JSON.stringify(sdk.userMessages) !== JSON.stringify(texts))
        throw new Error(`Anam user messages: ${JSON.stringify(sdk.userMessages)}`);
    },
    verifySaid: (text) => {
      expect(sdk.said).toEqual([text]);
    },
  };
});

adapterConformance('tavus', () => {
  const sdk = createDailySdkMock();
  const media = conformanceContext();
  const adapter = new TavusAdapter(() =>
    Promise.resolve({ default: sdk.factory } as unknown as typeof import('@daily-co/daily-js')),
  );
  const event = {
    participant: {
      user_id: 'tavus-replica-1',
      session_id: 'r1',
      tracks: { video: { persistentTrack: {} } },
    },
    type: 'video',
    track: {},
  } as DailyEventObject<'track-started'>;
  return {
    adapter,
    credentials: {
      type: 'tavus',
      conversation_id: 'c1',
      room_url: 'https://tavus.daily.co/c1',
      meeting_token: 'short-lived',
    },
    context: media.context,
    manualFrame: true,
    expectedProvider: 'tavus',
    firstFrame: () => {
      sdk.emit('track-started', event);
      media.fireFrame();
    },
    fail: () => {
      sdk.emit('error', { errorMsg: 'fatal' } as DailyEventObject<'error'>);
    },
    transcript: () => {
      sdk.emit('app-message', {
        data: {
          message_type: 'conversation',
          conversation_id: 'c1',
          event_type: 'conversation.utterance',
          inference_id: 'i1',
          seq: 1,
          properties: { role: 'pal', speech: 'hello' },
        },
      } as DailyEventObject<'app-message'>);
    },
    listenerCount: sdk.listenerCount,
    frameCallbackCount: media.frameCallbackCount,
    verifyControls: () => {
      if (!sdk.muted || sdk.device !== 'cam-2' || !sdk.camera || sdk.interrupted !== 1)
        throw new Error('Tavus controls were not applied');
    },
    verifyUserMessages: (texts) => {
      const expected = texts.map((text) => ({
        message_type: 'conversation',
        event_type: 'conversation.respond',
        conversation_id: 'c1',
        properties: { text },
      }));
      if (JSON.stringify(sdk.responds) !== JSON.stringify(expected))
        throw new Error(`Tavus responds: ${JSON.stringify(sdk.responds)}`);
    },
    verifySaid: (text) => {
      expect(sdk.sent[sdk.sent.length - 1]).toEqual({
        message_type: 'conversation',
        event_type: 'conversation.echo',
        conversation_id: 'c1',
        properties: { modality: 'text', text, done: true },
      });
    },
  };
});

adapterConformance('fake', () => {
  const adapter = new FakeAdapter();
  const media = conformanceContext();
  return {
    adapter,
    credentials: { type: 'anam', session_token: 'short-lived' },
    context: media.context,
    manualFrame: false,
    expectedProvider: 'anam',
    firstFrame: () => undefined,
    fail: () => {
      adapter.emit('failure', { provider: 'anam', kind: 'fake_failure' });
    },
    transcript: () => {
      adapter.emit('transcript', {
        id: 'fake:1',
        role: 'assistant',
        text: 'hello',
        final: true,
        interrupted: false,
        provider: 'anam',
      });
    },
    listenerCount: () => 0,
    frameCallbackCount: media.frameCallbackCount,
    verifyControls: () => {
      if (
        !adapter.calls.includes('mute:true') ||
        !adapter.calls.includes('mic:mic-2') ||
        !adapter.calls.includes('camera:true') ||
        !adapter.calls.includes('interrupt')
      )
        throw new Error('Fake controls were not applied');
    },
    verifyUserMessages: (texts) => {
      const sent = adapter.calls.filter((call) => call.startsWith('user:'));
      if (JSON.stringify(sent) !== JSON.stringify(texts.map((text) => `user:${text}`)))
        throw new Error(`Fake user messages: ${JSON.stringify(sent)}`);
    },
    verifySaid: (text) => {
      expect(adapter.calls).toContain(`say:${text}`);
    },
  };
});
