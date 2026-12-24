import { Emitter } from '../events';
import { PersonaError } from '../errors';
import type { SessionGrant } from '../api';
import type { AdapterContext, AdapterEvents, ClientAdapter } from './types';
import { createLogger } from '../logger';
import type { Logger } from '../logger';
import type Daily from '@daily-co/daily-js';
import type { DailyParticipant } from '@daily-co/daily-js';

type DailyModule = typeof import('@daily-co/daily-js');
type Call = ReturnType<typeof Daily.createCallObject>;
/**
 * Tavus `conversation.sensitivity` values. Sensitivity only tunes how eagerly Tavus ends a
 * user turn on a pause; it is NOT a manual commit mode. Push to talk relies on the SDK
 * server's commit gate (docs/design/push-to-talk.md §0), never on this setting.
 */
const PTT_PAUSE_SENSITIVITY = 'high';
const HANDS_FREE_PAUSE_SENSITIVITY = 'auto';
/**
 * Daily's documented app-message limit (4 KB). Daily measures `JSON.stringify(data).length`;
 * UTF-8 bytes are never fewer, so checking bytes is safe. Messages are not replayed to late
 * joiners, so a refused message is lost: oversize turns are rejected before commit.
 */
export const DAILY_APP_MESSAGE_MAX_BYTES = 4096;
/** Headroom kept below the Daily limit for Daily's own framing. */
const APP_MESSAGE_MARGIN_BYTES = 64;
/** The `conversation.respond` interaction that submits one finished user turn. */
function respondEnvelope(conversationId: string | undefined, text: string): object {
  return {
    message_type: 'conversation',
    event_type: 'conversation.respond',
    conversation_id: conversationId,
    properties: { text },
  };
}
/** The `conversation.echo` interaction: Tavus speaks the text as it is. */
function echoEnvelope(conversationId: string | undefined, text: string): object {
  return {
    message_type: 'conversation',
    event_type: 'conversation.echo',
    conversation_id: conversationId,
    properties: { modality: 'text', text, done: true },
  };
}
/** UTF-8 size of the serialized app message. */
function messageBytes(message: object): number {
  return new TextEncoder().encode(JSON.stringify(message)).length;
}
/**
 * Daily call objects created by this SDK, with the adapter using each. Module-level singleton
 * on purpose: Daily supports one call instance per page by default (several only with
 * `allowMultipleCallInstances`, which this SDK does not set), and `getCallInstance()` returns
 * that one, so ownership must be known across adapter instances. Weak, so a destroyed call
 * is never retained.
 */
const ownedCalls = new WeakMap<Call, TavusAdapter>();
/** Daily based Tavus adapter. */
export class TavusAdapter implements ClientAdapter {
  readonly events = new Emitter<AdapterEvents>();
  /** Signal used to estimate when the avatar starts speaking. */
  readonly speechOnsetSource = 'tavus_speech_event';
  private readonly cameraEvents = new Emitter<{ sharing: boolean }>();
  onCameraSharing(callback: (shared: boolean) => void): () => void {
    return this.cameraEvents.on('sharing', callback);
  }
  /** Tavus echoes `conversation.respond` text back as a user utterance. */
  readonly echoesUserMessages = true;
  /** Tavus finishes its greeting before it listens to the user. */
  readonly greetsBeforeListening = true;
  private call?: Call;
  private context?: AdapterContext;
  private stopping = false;
  private stopWatchingFrames?: () => void;
  private finishStart?: () => void;
  private seen = new Set<string>();
  private streamed = new Map<string, string>();
  private inputMode: AdapterContext['inputMode'] = 'hands_free';
  private conversationId?: string;
  /** Last speaking state and sequence per role: aliases and duplicates emit once. */
  private speakingState = new Map<'user' | 'assistant', { speaking: boolean; seq?: number }>();
  /** Re-read the flag after an await; `stop()` may have set it meanwhile. */
  private isStopping(): boolean {
    return this.stopping;
  }
  constructor(
    private readonly load: () => Promise<DailyModule> = () => import('@daily-co/daily-js'),
    private readonly logger: Logger = createLogger(),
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
      startVideoOff:
        !context.cameraToProvider || !context.cameraEnabled || Boolean(context.devices.camera),
      // Muted or push-to-talk users must not send audio before the first controls apply.
      startAudioOff: context.micMuted,
      audioSource: context.micStream.getAudioTracks()[0],
      // Left out without a chosen camera: Daily rejects the call when the key is undefined.
      ...(context.cameraToProvider && context.devices.camera
        ? { videoSource: context.devices.camera }
        : {}),
      inputSettings: { audio: { processor: { type: 'none' } } },
    });
    ownedCalls.set(call, this);
    this.call = call;
    let firstFrame: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      firstFrame = resolve;
      this.finishStart = resolve;
    });
    call.on('error', (event) => {
      const error: unknown = event.error;
      const type =
        typeof error === 'object' && error !== null && 'type' in error ? error.type : undefined;
      const rejected = [
        'ejected',
        'nbf-room',
        'nbf-token',
        'exp-room',
        'exp-token',
        'no-room',
        'meeting-full',
        'end-of-life',
        'not-allowed',
      ].some((reason) => reason === type);
      this.fail('daily_error', event.errorMsg, !rejected);
    });
    call.on('network-quality-change', ({ networkState }) => {
      if (this.stopping) return;
      if (networkState === 'warning' || networkState === 'bad')
        this.events.emit('networkQuality', 'weak');
      else if (networkState === 'good') this.events.emit('networkQuality', 'good');
    });
    call.on('left-meeting', () => {
      if (!this.stopping) this.fail('left_meeting', undefined, true);
    });
    call.on('participant-left', (event) => {
      if (event.participant.user_id.includes('tavus-replica'))
        this.fail('replica_left', undefined, true);
    });
    call.on('participant-updated', ({ participant }) => {
      if (participant.local) this.reportCameraSharing(participant);
    });
    call.on('track-started', (event) => {
      if (this.stopping) return;
      const participant = event.participant;
      if (event.type === 'video' && participant?.local) this.reportCameraSharing(participant);
      if (!participant?.user_id.includes('tavus-replica')) return;
      if (event.type === 'video') {
        context.videoEl.srcObject = new MediaStream([
          participant.tracks.video.persistentTrack ?? event.track,
        ]);
        this.watchFrames(context.videoEl, firstFrame);
        void context.videoEl.play().catch((cause: unknown) => {
          if (this.playbackFailed('video', cause)) firstFrame();
        });
      } else if (event.type === 'audio') {
        context.audioEl.srcObject = new MediaStream([
          participant.tracks.audio.persistentTrack ?? event.track,
        ]);
        void context.audioEl.play().catch((cause: unknown) => {
          this.playbackFailed('audio', cause);
        });
      }
    });
    call.on('track-stopped', ({ participant, type }) => {
      if (!this.stopping && type === 'video' && participant?.local)
        this.cameraEvents.emit('sharing', false);
    });
    call.on('app-message', (event) => {
      if (this.stopping) return;
      this.inbound(call, event.data, event.fromId);
    });
    await call.join({ url: credentials.room_url, token: credentials.meeting_token });
    // stop() during join already left and destroyed this call; do not report success.
    if (this.isStopping()) throw new Error('Adapter stopped during start');
    await ready;
    this.finishStart = undefined;
    if (this.isStopping()) throw new Error('Adapter stopped during start');
  }
  /**
   * Classify a rejected play(). Only `NotAllowedError` is the autoplay policy (ask for a
   * gesture); others, e.g. AbortError on a source change, are logged and the first frame
   * must still arrive. Returns whether autoplay was blocked.
   */
  private playbackFailed(media: 'audio' | 'video', cause: unknown): boolean {
    if (this.stopping) return false;
    if (cause instanceof DOMException && cause.name === 'NotAllowedError') {
      this.events.emit('autoplayBlocked', undefined);
      return true;
    }
    this.logger.warn('tavus.playback_failed', {
      media,
      error_class: cause instanceof DOMException || cause instanceof Error ? cause.name : 'unknown',
    });
    return false;
  }
  private reportCameraSharing(participant: DailyParticipant): void {
    if (this.stopping || !this.context?.cameraToProvider) return;
    const video = participant.tracks.video;
    const track = video.track ?? video.persistentTrack;
    this.cameraEvents.emit(
      'sharing',
      video.state === 'playable' && track?.readyState === 'live' && track.enabled,
    );
  }
  private fail(kind: string, detail?: string, transport = false): void {
    if (!this.stopping) this.events.emit('failure', { provider: 'tavus', kind, detail, transport });
  }
  private watchFrames(video: HTMLVideoElement, first: () => void): void {
    this.stopWatchingFrames?.();
    let active = true;
    let frameId: number | undefined;
    const beat = (): void => {
      if (!active) return;
      this.events.emit('videoFrame', undefined);
      first();
    };
    if (typeof video.requestVideoFrameCallback === 'function') {
      const tick: VideoFrameRequestCallback = () => {
        beat();
        if (active) frameId = video.requestVideoFrameCallback(tick);
      };
      frameId = video.requestVideoFrameCallback(tick);
    } else video.addEventListener('timeupdate', beat);
    this.stopWatchingFrames = () => {
      active = false;
      if (frameId !== undefined) video.cancelVideoFrameCallback(frameId);
      else video.removeEventListener('timeupdate', beat);
    };
  }
  /**
   * Accept an app message only from another participant of this conversation: a message
   * for another conversation, or one this browser sent itself, is dropped.
   */
  private inbound(call: Call, data: unknown, fromId: string | undefined): void {
    if (typeof data !== 'object' || data === null) return;
    const obj = data as Record<string, unknown>;
    if (obj.message_type !== 'conversation') return;
    const local = call.participants().local as { session_id?: string } | undefined;
    if (obj.conversation_id !== this.conversationId || (fromId && fromId === local?.session_id)) {
      this.logger.debug('tavus.app_message_dropped', {
        reason: obj.conversation_id !== this.conversationId ? 'conversation' : 'sender',
      });
      return;
    }
    this.message(obj);
  }
  private message(obj: Record<string, unknown>): void {
    if (typeof obj.event_type !== 'string') return;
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
      if (inferred) this.speakingChanged(inferred, speaking, obj.seq);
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
      const words = properties.speech.trim() ? properties.speech : undefined;
      const text =
        interrupted && obj.event_type === 'conversation.utterance'
          ? (this.streamed.get(id) ?? words)
          : (words ?? this.streamed.get(id));
      if (!text?.trim()) {
        // Tavus reports some utterances without a word, e.g. after a provider switch.
        if (role === 'user' && final) this.events.emit('noise', undefined);
        return;
      }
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
  /**
   * Emit a speaking change once: pal/replica aliases and repeated started/stopped events
   * collapse, and an event older (by `seq`) than the last one applied is ignored.
   */
  private speakingChanged(role: 'user' | 'assistant', speaking: boolean, seq: unknown): void {
    const previous = this.speakingState.get(role);
    const order = typeof seq === 'number' ? seq : undefined;
    if (previous?.seq !== undefined && order !== undefined && order < previous.seq) return;
    if (previous?.speaking === speaking) {
      if (order !== undefined) previous.seq = order;
      return;
    }
    this.speakingState.set(role, { speaking, seq: order ?? previous?.seq });
    this.events.emit('speaking', { role, speaking });
  }
  async stop(): Promise<void> {
    this.stopping = true;
    this.stopWatchingFrames?.();
    this.stopWatchingFrames = undefined;
    this.finishStart?.();
    this.finishStart = undefined;
    try {
      if (this.context?.cameraToProvider) this.call?.setLocalVideo(false, { discardTrack: true });
    } catch {
      this.logger.warn('tavus.camera_stop_failed');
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
      this.speakingState.clear();
      this.events.clear();
      this.cameraEvents.clear();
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
        conversation_id: this.conversationId,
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
    if (enabled) this.call?.setLocalVideo(true);
    else this.call?.setLocalVideo(false, { discardTrack: true });
    return { supported: true };
  }
  async setCameraDevice(id: string): Promise<void> {
    if (this.context?.cameraToProvider)
      await this.call?.setInputDevicesAsync({ videoDeviceId: id });
  }
  interrupt(): void {
    this.call?.sendAppMessage(
      {
        message_type: 'conversation',
        event_type: 'conversation.interrupt',
        conversation_id: this.conversationId,
      },
      '*',
    );
  }
  /**
   * Refuse a turn whose complete `conversation.respond` envelope would exceed Daily's
   * app-message limit (minus a margin). Called before the turn is committed.
   */
  validateUserMessage(text: string): void {
    const bytes = messageBytes(respondEnvelope(this.conversationId, text));
    if (bytes > DAILY_APP_MESSAGE_MAX_BYTES - APP_MESSAGE_MARGIN_BYTES)
      throw new PersonaError(
        'turn_too_long',
        `The turn is too long to send to the avatar (${bytes} bytes)`,
        'tavus',
      );
  }
  /** Send `conversation.respond`: Tavus treats the text as a finished user turn. */
  sendUserMessage(text: string): void {
    if (!this.call) throw new Error('Tavus call is not started');
    this.validateUserMessage(text);
    this.call.sendAppMessage(respondEnvelope(this.conversationId, text), '*');
  }
  /** Speak text without the LLM (`conversation.echo`). */
  say(text: string): void {
    if (!this.call) throw new Error('Tavus call is not started');
    const message = echoEnvelope(this.conversationId, text);
    if (messageBytes(message) > DAILY_APP_MESSAGE_MAX_BYTES - APP_MESSAGE_MARGIN_BYTES)
      throw new PersonaError('say_too_long', 'The words are too long for Tavus', 'tavus');
    this.call.sendAppMessage(message, '*');
  }
}
