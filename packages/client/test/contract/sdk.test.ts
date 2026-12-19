// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { AnamEvent, ConnectionClosedCode, createClient } from '@anam-ai/js-sdk';
import type { DailyCallOptions, DailyFactoryOptions, DailyEventObject } from '@daily-co/daily-js';
import { createAnamSdkMock, createDailySdkMock } from './sdk-mocks';

describe('pinned provider SDK contracts', () => {
  it('uses the Anam 4.31 event and close enum values', () => {
    const sdk = createAnamSdkMock();
    const observed: ConnectionClosedCode[] = [];
    sdk.client.addListener(AnamEvent.CONNECTION_CLOSED, (reason) => {
      observed.push(reason);
    });
    sdk.emit(AnamEvent.CONNECTION_CLOSED, ConnectionClosedCode.WEBRTC_FAILURE);
    expect(AnamEvent.VIDEO_PLAY_STARTED).toBe('VIDEO_PLAY_STARTED');
    expect(observed).toEqual([ConnectionClosedCode.WEBRTC_FAILURE]);
  });
  it('type-checks Anam client options against the installed SDK', () => {
    const options = {
      disableInputAudio: false,
      api: { retry: { maxAttempts: 1 }, requestTimeoutMs: 8000 },
      metrics: { disableClientMetrics: true },
    } satisfies NonNullable<Parameters<typeof createClient>[1]>;
    expect(options.api.requestTimeoutMs).toBe(8000);
  });
  it('type-checks Daily room settings and fatal event handlers', () => {
    const factoryOptions = {
      startVideoOff: true,
      startAudioOff: false,
      inputSettings: { audio: { processor: { type: 'none' } } },
    } satisfies DailyFactoryOptions;
    const joinOptions = {
      url: 'https://tavus.daily.co/c1',
      token: 'short-lived',
    } satisfies DailyCallOptions;
    const sdk = createDailySdkMock();
    const messages: string[] = [];
    sdk.call.on('error', (event) => {
      messages.push(event.errorMsg);
    });
    sdk.emit('error', { errorMsg: 'fatal' } as DailyEventObject<'error'>);
    expect(messages).toEqual(['fatal']);
    expect(factoryOptions.inputSettings.audio.processor.type).toBe('none');
    expect(joinOptions.url).toContain('daily.co');
  });
});
