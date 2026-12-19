import { Emitter } from '../events';
import { PersonaError } from '../errors';
import type { SessionGrant } from '../api';
import type { AdapterContext, AdapterEvents, ClientAdapter } from './types';
import type Daily from '@daily-co/daily-js';

type DailyModule = typeof import('@daily-co/daily-js');
type Call = ReturnType<typeof Daily.createCallObject>;
const PTT_PAUSE_SENSITIVITY = 'high';
const HANDS_FREE_PAUSE_SENSITIVITY = 'auto';
/**
 * Daily call objects created by this SDK, with the adapter using each. Module-level singleton
 * on purpose: Daily allows one call object per page, so ownership must be known across
 * adapter instances. Weak, so a destroyed call is never retained.
 */
const ownedCalls = new WeakMap<Call, TavusAdapter>();
/** Daily based Tavus adapter. */
export class TavusAdapter implements ClientAdapter {
  readonly events = new Emitter<AdapterEvents>();
  /** Tavus echoes `conversation.respond` text back as a user utterance. */
  readonly echoesUserMessages = true;
  private call?: Call;
  private context?: AdapterContext;
  private stopping = false;
  private frameId?: number;
  private timeupdate?: () => void;
  private seen = new Set<string>();
  private streamed = new Map<string, string>();
  private inputMode: AdapterContext['inputMode'] = 'hands_free';
  private conversationId?: string;
  /** Re-read the flag after an await; `stop()` may have set it meanwhile. */
  private isStopping(): boolean {
    return this.stopping;
  }
  constructor(
    private readonly load: () => Promise<DailyModule> = () => import('@daily-co/daily-js'),
  ) {}
  async start(credentials: SessionGrant['credentials'], context: AdapterContext): Promise<void> {
    if (credentials.type !== 'tavus') throw new Error('Wrong credentials');
    this.context = context;
    this.conversationId = credentials.conversation_id;
    const Daily = (await this.load()).default;
    // stop() may have run while the SDK module was loading: join nothing.
    if (this.isStopping()) throw new Error('Adapter stopped before start');
    const existing = Daily.getCallInstance();
    if (existing && !ownedCalls.has(existing))
      // Another part of the page owns a Daily call: never disconnect it.
      throw new PersonaError(
        'daily_call_conflict',
        'Another Daily call is active on this page',
        'tavus',
      );
    const owner = existing ? ownedCalls.get(existing) : undefined;
    if (owner && owner !== this && owner.call === existing && !owner.isStopping())
      // Another persona room of this page is live on it: never cut its call.
      throw new PersonaError(
        'daily_call_conflict',
        'Another persona session is using the Daily call on this page',
        'tavus',
      );
    if (existing) {
      // A call this SDK created and failed to release (e.g. a timed-out stop).
      ownedCalls.delete(existing);
      try {
        await existing.leave();
      } finally {
        await existing.destroy();
      }
    }
    if (this.isStopping()) throw new Error('Adapter stopped before start');
    const call = Daily.createCallObject({
      startVideoOff: !context.cameraToProvider || !context.cameraEnabled,
      // Muted or push-to-talk users must not send audio before the first controls apply.
      startAudioOff: context.micMuted,
      audioSource: context.micStream.getAudioTracks()[0],
      inputSettings: { audio: { processor: { type: 'none' } } },
    });
    ownedCalls.set(call, this);
    this.call = call;
    let firstFrame: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      firstFrame = resolve;
    });
    call.on('error', (event) => {
      this.fail('daily_error', event.errorMsg);
    });
    call.on('left-meeting', () => {
      if (!this.stopping) this.fail('left_meeting');
    });
    call.on('participant-left', (event) => {
      if (event.participant.user_id.includes('tavus-replica')) this.fail('replica_left');
    });
    call.on('track-started', (event) => {
      const participant = event.participant;
      if (!participant?.user_id.includes('tavus-replica')) return;
      if (event.type === 'video') {
        context.videoEl.srcObject = new MediaStream([
          participant.tracks.video.persistentTrack ?? event.track,
        ]);
        this.watchFrames(context.videoEl, firstFrame);
        void context.videoEl.play().catch(() => {
          this.events.emit('autoplayBlocked', undefined);
          firstFrame();
        });
      } else if (event.type === 'audio') {
        context.audioEl.srcObject = new MediaStream([
          participant.tracks.audio.persistentTrack ?? event.track,
        ]);
        void context.audioEl.play().catch(() => {
          this.events.emit('autoplayBlocked', undefined);
        });
      }
    });
    call.on('app-message', (event) => {
      this.message(event.data);
    });
    await call.join({ url: credentials.room_url, token: credentials.meeting_token });
    // stop() during join already left and destroyed this call; do not report success.
    if (this.isStopping()) throw new Error('Adapter stopped during start');
    await ready;
  }
  private fail(kind: string, detail?: string): void {
    if (!this.stopping) this.events.emit('failure', { provider: 'tavus', kind, detail });
  }
  private watchFrames(video: HTMLVideoElement, first: () => void): void {
    const beat = (): void => {
      this.events.emit('videoFrame', undefined);
      first();
    };
    if (typeof video.requestVideoFrameCallback === 'function') {
      const tick: VideoFrameRequestCallback = () => {
        beat();
        this.frameId = video.requestVideoFrameCallback(tick);
      };
      this.frameId = video.requestVideoFrameCallback(tick);
    } else {
      this.timeupdate = beat;
      video.addEventListener('timeupdate', beat);
    }
  }
  private message(data: unknown): void {
    if (typeof data !== 'object' || data === null) return;
    const obj = data as Record<string, unknown>;
    if (obj.message_type !== 'conversation' || typeof obj.event_type !== 'string') return;
    const properties =
      typeof obj.properties === 'object' && obj.properties !== null
        ? (obj.properties as Record<string, unknown>)
        : {};
    const role =
      properties.role === 'user'
        ? 'user'
        : properties.role === 'pal' || properties.role === 'replica'
          ? 'assistant'
          : undefined;
    if (obj.event_type === 'conversation.left' && role === 'assistant') this.fail('replica_left');
    if (
      obj.event_type.includes('started_speaking') ||
      obj.event_type.includes('stopped_speaking')
    ) {
      const speaking = obj.event_type.includes('started_speaking');
      const inferred = obj.event_type.includes('replica.')
        ? 'assistant'
        : obj.event_type.includes('user.')
          ? 'user'
          : role;
      if (inferred) this.events.emit('speaking', { role: inferred, speaking });
    }
    if (
      (obj.event_type === 'conversation.utterance' ||
        obj.event_type === 'conversation.utterance.streaming') &&
      role &&
      typeof properties.speech === 'string'
    ) {
      const id = `tavus:${String(obj.inference_id ?? obj.turn_idx ?? obj.seq)}:${role}`;
      const final = obj.event_type === 'conversation.utterance' || properties.final === true;
      const key = `${id}:${obj.event_type}:${properties.speech}:${String(properties.final === true)}:${String(properties.interrupted === true || properties.is_interrupted === true)}`;
      if (this.seen.has(key)) return;
      this.seen.add(key);
      if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value ?? '');
      if (obj.event_type === 'conversation.utterance.streaming') {
        this.streamed.set(id, properties.speech);
        if (this.streamed.size > 1000)
          this.streamed.delete(this.streamed.keys().next().value ?? '');
      }
      const interrupted = properties.interrupted === true || properties.is_interrupted === true;
      const text =
        interrupted && obj.event_type === 'conversation.utterance'
          ? (this.streamed.get(id) ?? properties.speech)
          : properties.speech;
      this.events.emit('transcript', {
        id,
        role,
        text,
        final,
        interrupted,
        provider: 'tavus',
        seq: typeof obj.seq === 'number' ? obj.seq : undefined,
      });
    }
  }
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.context) {
      if (this.frameId !== undefined) this.context.videoEl.cancelVideoFrameCallback(this.frameId);
      if (this.timeupdate) this.context.videoEl.removeEventListener('timeupdate', this.timeupdate);
    }
    try {
      if (this.call) {
        try {
          await this.call.leave();
        } finally {
          ownedCalls.delete(this.call);
          await this.call.destroy();
        }
      }
    } finally {
      this.context?.micStream.getTracks().forEach((track) => {
        track.stop();
      });
      this.call = undefined;
      this.context = undefined;
      this.seen.clear();
      this.streamed.clear();
      this.events.clear();
    }
  }
  setMicMuted(muted: boolean): void {
    this.call?.setLocalAudio(!muted);
  }
  setInputMode(mode: AdapterContext['inputMode']): void {
    if (mode === this.inputMode) return;
    this.inputMode = mode;
    this.call?.sendAppMessage(
      {
        message_type: 'conversation',
        event_type: 'conversation.sensitivity',
        properties: {
          participant_pause_sensitivity:
            mode === 'push_to_talk' ? PTT_PAUSE_SENSITIVITY : HANDS_FREE_PAUSE_SENSITIVITY,
        },
      },
      '*',
    );
  }
  async setMicDevice(id: string): Promise<void> {
    await this.call?.setInputDevicesAsync({ audioDeviceId: id });
  }
  setCameraEnabled(enabled: boolean): { supported: boolean } {
    if (!this.context?.cameraToProvider) return { supported: false };
    this.call?.setLocalVideo(enabled);
    return { supported: true };
  }
  async setCameraDevice(id: string): Promise<void> {
    if (this.context?.cameraToProvider)
      await this.call?.setInputDevicesAsync({ videoDeviceId: id });
  }
  interrupt(): void {
    this.call?.sendAppMessage(
      { message_type: 'conversation', event_type: 'conversation.interrupt' },
      '*',
    );
  }
  /** Send `conversation.respond`: Tavus treats the text as a finished user turn. */
  sendUserMessage(text: string): void {
    if (!this.call) throw new Error('Tavus call is not started');
    this.call.sendAppMessage(
      {
        message_type: 'conversation',
        event_type: 'conversation.respond',
        conversation_id: this.conversationId,
        properties: { text },
      },
      '*',
    );
  }
}
