// @vitest-environment jsdom
/**
 * Review 1 high findings, adapter half: H6 (foreign Daily calls), H7 (mute before the first
 * outgoing audio), H18 (no untracked Anam clone) and M1 (Anam playback only after attach).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnamEvent } from '@anam-ai/js-sdk';
import type { DailyCall } from '@daily-co/daily-js';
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
type DailyModule = typeof import('@daily-co/daily-js');
type AnamModule = typeof import('@anam-ai/js-sdk');

beforeEach(() => {
  vi.useFakeTimers();
  ConformanceTrack.all.length = 0;
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
async function flush(steps = 12): Promise<void> {
  for (let step = 0; step < steps; step++) await Promise.resolve();
}
function anamAdapter(sdk: ReturnType<typeof createAnamSdkMock>): AnamAdapter {
  return new AnamAdapter(() =>
    Promise.resolve({ createClient: () => sdk.client } as unknown as AnamModule),
  );
}

describe('Tavus Daily call ownership (H6)', () => {
  it('refuses to start next to a foreign Daily call and leaves it connected', async () => {
    const sdk = createDailySdkMock();
    const foreign = { leave: vi.fn(), destroy: vi.fn() };
    const create = vi.spyOn(sdk.factory, 'createCallObject');
    vi.spyOn(sdk.factory, 'getCallInstance').mockReturnValue(foreign as unknown as DailyCall);
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as DailyModule),
    );
    const media = conformanceContext();
    await expect(adapter.start(tavusCredentials, media.context)).rejects.toMatchObject({
      code: 'daily_call_conflict',
    });
    expect(foreign.leave).not.toHaveBeenCalled();
    expect(foreign.destroy).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    await adapter.stop();
  });

  it('refuses to take over a Daily call another live persona room is using (N15)', async () => {
    const first = createDailySdkMock();
    const live = new TavusAdapter(() =>
      Promise.resolve({ default: first.factory } as unknown as DailyModule),
    );
    void live.start(tavusCredentials, conformanceContext().context).catch(() => undefined);
    await flush();
    const second = createDailySdkMock();
    vi.spyOn(second.factory, 'getCallInstance').mockReturnValue(first.call as DailyCall);
    const create = vi.spyOn(second.factory, 'createCallObject');
    const next = new TavusAdapter(() =>
      Promise.resolve({ default: second.factory } as unknown as DailyModule),
    );
    await expect(next.start(tavusCredentials, conformanceContext().context)).rejects.toMatchObject({
      code: 'daily_call_conflict',
    });
    expect(first.left).toBe(false);
    expect(first.destroyed).toBe(false);
    expect(create).not.toHaveBeenCalled();
    await next.stop();
    await live.stop();
  });
  it('replaces a Daily call this SDK created and never released', async () => {
    const first = createDailySdkMock();
    const leftover = new TavusAdapter(() =>
      Promise.resolve({ default: first.factory } as unknown as DailyModule),
    );
    const firstMedia = conformanceContext();
    const starting = leftover.start(tavusCredentials, firstMedia.context);
    await flush();
    void starting.catch(() => undefined); // never reaches a first frame in this test
    // Its stop hangs on leave (e.g. a network drop): the call is left behind, still owned.
    vi.spyOn(first.call as DailyCall, 'leave').mockReturnValueOnce(new Promise(() => undefined));
    void leftover.stop();
    await flush();
    const second = createDailySdkMock();
    vi.spyOn(second.factory, 'getCallInstance').mockReturnValue(first.call as DailyCall);
    const create = vi.spyOn(second.factory, 'createCallObject');
    const next = new TavusAdapter(() =>
      Promise.resolve({ default: second.factory } as unknown as DailyModule),
    );
    void next.start(tavusCredentials, conformanceContext().context).catch(() => undefined);
    await flush();
    expect(first.left).toBe(true);
    expect(first.destroyed).toBe(true);
    expect(create).toHaveBeenCalledOnce();
    await next.stop();
  });
});

describe('mute before the first outgoing audio (H7)', () => {
  it.each([true, false])('starts Daily with startAudioOff=%s', async (muted) => {
    const sdk = createDailySdkMock();
    const create = vi.spyOn(sdk.factory, 'createCallObject');
    const adapter = new TavusAdapter(() =>
      Promise.resolve({ default: sdk.factory } as unknown as DailyModule),
    );
    const media = conformanceContext();
    void adapter
      .start(tavusCredentials, { ...media.context, micMuted: muted })
      .catch(() => undefined);
    await flush();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ startAudioOff: muted }));
    await adapter.stop();
  });

  it('mutes Anam input and disables the sent track before streaming starts', async () => {
    const sdk = createAnamSdkMock();
    const order: string[] = [];
    const mute = vi.spyOn(sdk.client, 'muteInputAudio');
    mute.mockImplementation(() => {
      order.push('mute');
      return { isMuted: true } as ReturnType<typeof sdk.client.muteInputAudio>;
    });
    const media = conformanceContext();
    const track = media.context.micStream.getAudioTracks()[0] as unknown as ConformanceTrack;
    let enabledAtStream: boolean | undefined;
    sdk.client.streamToVideoElement = () => {
      order.push('stream');
      enabledAtStream = track.enabled;
      return Promise.resolve();
    };
    const adapter = anamAdapter(sdk);
    const starting = adapter.start(anamCredentials, { ...media.context, micMuted: true });
    await flush();
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    expect(order).toEqual(['mute', 'stream']);
    expect(enabledAtStream).toBe(false);
    await adapter.stop();
  });

  it('leaves Anam input unmuted when the user is not muted', async () => {
    const sdk = createAnamSdkMock();
    const mute = vi.spyOn(sdk.client, 'muteInputAudio');
    const adapter = anamAdapter(sdk);
    const media = conformanceContext();
    const starting = adapter.start(anamCredentials, media.context);
    await flush();
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    expect(mute).not.toHaveBeenCalled();
    await adapter.stop();
  });
});

describe('Anam stream ownership (H18)', () => {
  it('hands the attempt stream itself to the SDK and creates no extra clone', async () => {
    const sdk = createAnamSdkMock();
    const media = conformanceContext();
    const stream = vi.spyOn(sdk.client, 'streamToVideoElement');
    const clone = vi.spyOn(media.context.micStream, 'clone');
    const adapter = anamAdapter(sdk);
    const starting = adapter.start(anamCredentials, media.context);
    await flush();
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    expect(stream).toHaveBeenCalledWith(media.context.videoEl.id, media.context.micStream);
    expect(clone).not.toHaveBeenCalled();
    await adapter.stop();
    expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  });
});

describe('Anam playback after attach (M1)', () => {
  it('does not call play() before the SDK attaches the stream', async () => {
    const sdk = createAnamSdkMock();
    const media = conformanceContext();
    const play = vi.fn(() => Promise.resolve());
    media.context.videoEl.play = play;
    const adapter = anamAdapter(sdk);
    const starting = adapter.start(anamCredentials, media.context);
    await flush();
    sdk.emit(AnamEvent.VIDEO_STREAM_STARTED, media.context.micStream); // no srcObject yet
    await flush();
    expect(play).not.toHaveBeenCalled();
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    await adapter.stop();
  });

  it('plays once the SDK has attached the stream', async () => {
    const sdk = createAnamSdkMock();
    const media = conformanceContext();
    let attachedAtPlay: unknown;
    media.context.videoEl.play = vi.fn(() => {
      attachedAtPlay = media.context.videoEl.srcObject;
      return Promise.resolve();
    });
    const adapter = anamAdapter(sdk);
    const starting = adapter.start(anamCredentials, media.context);
    await flush();
    sdk.emit(AnamEvent.VIDEO_STREAM_STARTED, media.context.micStream);
    media.context.videoEl.srcObject = media.context.micStream; // the SDK assigns right after
    await flush();
    expect(attachedAtPlay).toBe(media.context.micStream);
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    await adapter.stop();
  });

  it('treats a non-autoplay play failure as not started until the first frame', async () => {
    const sdk = createAnamSdkMock();
    const media = conformanceContext();
    media.context.videoEl.play = () => Promise.reject(new DOMException('replaced', 'AbortError'));
    const adapter = anamAdapter(sdk);
    let blocked = 0;
    adapter.events.on('autoplayBlocked', () => {
      blocked++;
    });
    let started = false;
    const starting = adapter.start(anamCredentials, media.context).then(() => {
      started = true;
    });
    await flush();
    sdk.emit(AnamEvent.VIDEO_STREAM_STARTED, media.context.micStream);
    media.context.videoEl.srcObject = media.context.micStream;
    await flush();
    expect(blocked).toBe(0);
    expect(started).toBe(false);
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    expect(started).toBe(true);
    await adapter.stop();
  });

  it('ignores a play rejection that arrives after stop', async () => {
    const sdk = createAnamSdkMock();
    const media = conformanceContext();
    let reject: (cause: unknown) => void = () => undefined;
    media.context.videoEl.play = () =>
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      });
    const adapter = anamAdapter(sdk);
    let blocked = 0;
    adapter.events.on('autoplayBlocked', () => {
      blocked++;
    });
    const starting = adapter.start(anamCredentials, media.context);
    await flush();
    sdk.emit(AnamEvent.VIDEO_STREAM_STARTED, media.context.micStream);
    media.context.videoEl.srcObject = media.context.micStream;
    await flush();
    sdk.emit(AnamEvent.VIDEO_PLAY_STARTED);
    await starting;
    await adapter.stop();
    reject(new DOMException('blocked', 'NotAllowedError'));
    await flush();
    expect(blocked).toBe(0);
  });
});
