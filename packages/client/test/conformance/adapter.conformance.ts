import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientAdapter, AdapterContext } from '../../src/adapters/types';
import type { SessionGrant } from '../../src/api';
import type { TranscriptEvent } from '../../src/transcript';

/** Track fake used to verify ownership and teardown. */
export class ConformanceTrack {
  static readonly all: ConformanceTrack[] = [];
  stopped = false;
  enabled = true;
  constructor(
    readonly kind: 'audio' | 'video' = 'audio',
    private readonly deviceId?: string,
  ) {
    ConformanceTrack.all.push(this);
  }
  get readyState(): MediaStreamTrackState {
    return this.stopped ? 'ended' : 'live';
  }
  getSettings(): MediaTrackSettings {
    return { deviceId: this.deviceId };
  }
  stop(): void {
    this.stopped = true;
  }
  clone(): ConformanceTrack {
    return new ConformanceTrack(this.kind, this.deviceId);
  }
}

/** Minimal MediaStream fake with observable cloned tracks. */
export class ConformanceStream {
  private tracks: ConformanceTrack[];
  constructor(tracks: ConformanceTrack[] = []) {
    this.tracks = tracks;
  }
  clone(): ConformanceStream {
    return new ConformanceStream(this.tracks.map((track) => track.clone()));
  }
  getTracks(): ConformanceTrack[] {
    return [...this.tracks];
  }
  getAudioTracks(): ConformanceTrack[] {
    return this.tracks.filter((track) => track.kind === 'audio');
  }
  getVideoTracks(): ConformanceTrack[] {
    return this.tracks.filter((track) => track.kind === 'video');
  }
  addTrack(track: ConformanceTrack): void {
    this.tracks.push(track);
  }
  removeTrack(track: ConformanceTrack): void {
    this.tracks = this.tracks.filter((item) => item !== track);
  }
}

/** Fixture supplied by each concrete provider to the unchanged suite. */
export interface AdapterFixture {
  adapter: ClientAdapter;
  credentials: SessionGrant['credentials'];
  context: AdapterContext;
  manualFrame: boolean;
  expectedProvider: 'anam' | 'tavus';
  firstFrame(): void;
  fail(): void;
  transcript(): void;
  listenerCount(): number;
  frameCallbackCount(): number;
  verifyControls(): void;
  /** Throws unless the provider received exactly these user messages, in order. */
  verifyUserMessages(texts: string[]): void;
  /** Throws unless the provider was asked to speak exactly this text, and nothing else. */
  verifySaid(text: string): void;
}

/** Create DOM media elements with observable frame callback cancellation. */
export function conformanceContext(): {
  context: AdapterContext;
  fireFrame(): void;
  frameCallbackCount(): number;
} {
  Object.defineProperty(globalThis, 'MediaStream', {
    configurable: true,
    value: ConformanceStream,
  });
  const videoEl = document.createElement('video');
  videoEl.id = `conformance-${Math.random().toString(36).slice(2)}`;
  videoEl.play = () => Promise.resolve();
  const callbacks = new Map<number, VideoFrameRequestCallback>();
  let nextId = 0;
  videoEl.requestVideoFrameCallback = (callback) => {
    const id = ++nextId;
    callbacks.set(id, callback);
    return id;
  };
  videoEl.cancelVideoFrameCallback = (id) => {
    callbacks.delete(id);
  };
  document.body.append(videoEl);
  const audioEl = document.createElement('audio');
  audioEl.play = () => Promise.resolve();
  const context: AdapterContext = {
    videoEl,
    audioEl,
    micStream: new ConformanceStream([new ConformanceTrack()]) as unknown as MediaStream,
    inputMode: 'hands_free',
    micMuted: false,
    cameraEnabled: true,
    cameraToProvider: true,
    devices: {},
  };
  return {
    context,
    fireFrame: () => {
      const ready = [...callbacks.values()];
      callbacks.clear();
      for (const callback of ready) callback(0, {} as VideoFrameCallbackMetadata);
    },
    frameCallbackCount: () => callbacks.size,
  };
}

/** Standard provider adapter contract run without changes for every implementation. */
export function adapterConformance(name: string, make: () => AdapterFixture): void {
  describe(`${name} adapter conformance`, () => {
    let fixture: AdapterFixture;
    beforeEach(() => {
      vi.useFakeTimers();
      ConformanceTrack.all.length = 0;
      fixture = make();
    });
    afterEach(async () => {
      await fixture.adapter.stop();
      expect(fixture.listenerCount()).toBe(0);
      expect(fixture.adapter.events.count()).toBe(0);
      expect(fixture.frameCallbackCount()).toBe(0);
      expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      fixture.context.videoEl.remove();
      vi.useRealTimers();
    });
    it('resolves start only after a video frame', async () => {
      let resolved = false;
      const starting = fixture.adapter.start(fixture.credentials, fixture.context).then(() => {
        resolved = true;
      });
      if (fixture.manualFrame)
        for (let step = 0; step < 10 && fixture.listenerCount() === 0; step++)
          await Promise.resolve();
      if (fixture.manualFrame) expect(resolved).toBe(false);
      fixture.firstFrame();
      await starting;
      expect(resolved).toBe(true);
    });
    it('stops idempotently and suppresses failures after stop', async () => {
      const failures: string[] = [];
      fixture.adapter.events.on('failure', (signal) => {
        failures.push(signal.kind);
      });
      const starting = fixture.adapter.start(fixture.credentials, fixture.context);
      if (fixture.manualFrame)
        for (let step = 0; step < 10 && fixture.listenerCount() === 0; step++)
          await Promise.resolve();
      fixture.firstFrame();
      await starting;
      await fixture.adapter.stop();
      await fixture.adapter.stop();
      fixture.fail();
      expect(failures).toEqual([]);
    });
    it('implements media controls and emits normalized transcripts', async () => {
      const turns: TranscriptEvent[] = [];
      fixture.adapter.events.on('transcript', (turn) => {
        turns.push(turn);
      });
      const starting = fixture.adapter.start(fixture.credentials, fixture.context);
      if (fixture.manualFrame)
        for (let step = 0; step < 10 && fixture.listenerCount() === 0; step++)
          await Promise.resolve();
      fixture.firstFrame();
      await starting;
      await fixture.adapter.setMicMuted(true);
      await fixture.adapter.setMicDevice('mic-2');
      await fixture.adapter.setCameraDevice('cam-2');
      const camera = await fixture.adapter.setCameraEnabled(true);
      expect(typeof camera.supported).toBe('boolean');
      fixture.adapter.interrupt();
      fixture.verifyControls();
      fixture.transcript();
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({
        role: 'assistant',
        text: 'hello',
        final: true,
        interrupted: false,
        provider: fixture.expectedProvider,
      });
    });
    it('forwards a committed user message to the provider', async () => {
      const starting = fixture.adapter.start(fixture.credentials, fixture.context);
      if (fixture.manualFrame)
        for (let step = 0; step < 10 && fixture.listenerCount() === 0; step++)
          await Promise.resolve();
      fixture.firstFrame();
      await starting;
      await fixture.adapter.sendUserMessage('hello there how are you');
      fixture.verifyUserMessages(['hello there how are you']);
    });
    it('has the avatar speak given words without a user message', async () => {
      const starting = fixture.adapter.start(fixture.credentials, fixture.context);
      if (fixture.manualFrame)
        for (let step = 0; step < 10 && fixture.listenerCount() === 0; step++)
          await Promise.resolve();
      fixture.firstFrame();
      await starting;
      await fixture.adapter.say?.('Are you still there?');
      fixture.verifySaid('Are you still there?');
      fixture.verifyUserMessages([]);
    });
  });
}
