import { Emitter } from '../events';
import { PersonaError } from '../errors';
import type { AdapterContext, AdapterEvents, ClientAdapter } from './types';
import type { SessionGrant } from '../api';
import { createLogger } from '../logger';
import type { Logger } from '../logger';

type AnamModule = typeof import('@anam-ai/js-sdk');
type InputMode = AdapterContext['inputMode'];
/** Anam `voiceDetectionOptions` per input mode, from the grant's `client_config.ptt.anam`. */
type VoiceDetection = Partial<Record<InputMode, Record<string, unknown>>>;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Read `ptt.anam = {push_to_talk: {...}, hands_free: {...}}`; anything else is ignored. */
function voiceDetection(ptt: AdapterContext['ptt']): VoiceDetection {
  const anam = ptt?.anam;
  if (!isRecord(anam)) return {};
  const sets: VoiceDetection = {};
  if (isRecord(anam.push_to_talk)) sets.push_to_talk = anam.push_to_talk;
  if (isRecord(anam.hands_free)) sets.hands_free = anam.hands_free;
  return sets;
}
const NOISE = /\*{1,2}\s*inaudible\s*\*{1,2}|[[(]\s*inaudible\s*[\])]/gi;
/** Remove the marks Anam's speech recognition writes for sound that was not speech. */
function withoutNoise(text: string): string {
  const spoken = text.replace(NOISE, ' ');
  return spoken === text ? text : spoken.replace(/\s+/g, ' ').trim();
}
/** Browser Anam adapter. The SDK module is loaded only when selected. */
export class AnamAdapter implements ClientAdapter {
  readonly events = new Emitter<AdapterEvents>();
  /** Signal used to estimate when the avatar starts speaking. */
  readonly speechOnsetSource = 'anam_message_stream';
  private client?: ReturnType<AnamModule['createClient']>;
  private context?: AdapterContext;
  private stopping = false;
  private closed = false;
  private frameId?: number;
  private timeupdate?: () => void;
  private frameFallback?: Map<number, () => void>;
  private nextFrameId = 0;
  private chunks = new Map<string, string>();
  private listeners: Array<{ event: string; callback: (...args: never[]) => void }> = [];
  private reportedId?: string;
  /** The data channel that carries typed user messages is open (DATA_CHANNEL_OPEN seen). */
  private channelOpen = false;
  private idPoll?: ReturnType<typeof setInterval>;
  private startInFlight?: Promise<void>;
  /** Turn-detection settings per input mode (empty when the server sent none). */
  private voiceSets: VoiceDetection = {};
  /** The input mode the session wants, and the one whose settings Anam last received. */
  private desiredMode?: InputMode;
  private appliedMode?: InputMode;
  /** Re-read the flag after an await; `stop()` may have set it meanwhile. */
  private isStopping(): boolean {
    return this.stopping;
  }
  constructor(
    private readonly load: () => Promise<AnamModule> = () => import('@anam-ai/js-sdk'),
    private readonly logger: Logger = createLogger(),
  ) {}
  private listen(
    client: ReturnType<AnamModule['createClient']>,
    event: string,
    callback: (...args: never[]) => void,
  ): void {
    client.addListener(event as never, callback as never);
    this.listeners.push({ event, callback });
  }
  async start(credentials: SessionGrant['credentials'], context: AdapterContext): Promise<void> {
    const run = this.run(credentials, context);
    this.startInFlight = run;
    try {
      await run;
    } finally {
      this.startInFlight = undefined;
    }
  }
  /**
   * Emit Anam's session id once, as soon as the SDK knows it. The SDK sets it when the
   * engine session is created but emits nothing until SESSION_READY, which may never
   * come; the server needs the id to stop a billable session on every path.
   */
  private captureSessionId(client: ReturnType<AnamModule['createClient']>): void {
    const id = client.getActiveSessionId();
    if (!id || id === this.reportedId) return;
    this.reportedId = id;
    if (this.idPoll !== undefined) clearInterval(this.idPoll);
    this.idPoll = undefined;
    this.events.emit('providerSessionId', id);
  }
  private async run(
    credentials: SessionGrant['credentials'],
    context: AdapterContext,
  ): Promise<void> {
    if (credentials.type !== 'anam') throw new Error('Wrong credentials');
    this.context = context;
    this.voiceSets = voiceDetection(context.ptt);
    this.desiredMode = context.inputMode;
    const { createClient } = await this.load();
    // stop() may have run while the SDK module was loading: start nothing.
    if (this.isStopping()) throw new Error('Adapter stopped before start');
    const client = createClient(credentials.session_token, {
      disableInputAudio: false,
      api: { retry: { maxAttempts: 1 }, requestTimeoutMs: 8000 },
      metrics: { disableClientMetrics: true },
    });
    this.client = client;
    this.listen(client, 'DATA_CHANNEL_OPEN', () => {
      this.channelOpen = true;
      this.applyVoiceDetection();
    });
    this.listen(client, 'SERVER_WARNING', (message: string) => {
      // Non-fatal (e.g. a rejected persona_config update): the session continues.
      this.events.emit('warning', { provider: 'anam', detail: message });
    });
    this.listen(client, 'CONNECTION_CLOSED', (reason: string, detail?: string) => {
      this.channelOpen = false;
      if (this.closed || this.stopping) return;
      this.closed = true;
      if (reason !== 'CONNECTION_CLOSED_CODE_NORMAL')
        this.events.emit('failure', {
          provider: 'anam',
          kind: reason,
          detail,
          transport: reason !== 'CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION',
        });
    });
    this.listen(client, 'MIC_PERMISSION_DENIED', () => {
      this.events.emit('failure', { provider: 'anam', kind: 'mic_permission_denied' });
    });
    this.listen(client, 'SESSION_READY', () => {
      this.captureSessionId(client);
    });
    this.listen(client, 'USER_SPEECH_STARTED', () => {
      this.events.emit('speaking', { role: 'user', speaking: true });
    });
    this.listen(client, 'USER_SPEECH_ENDED', () => {
      this.events.emit('speaking', { role: 'user', speaking: false });
    });
    this.listen(
      client,
      'MESSAGE_STREAM_EVENT_RECEIVED',
      (message: {
        id: string;
        role: string;
        content: string;
        endOfSpeech: boolean;
        interrupted: boolean;
      }) => {
        const role = message.role.toLowerCase() === 'user' ? 'user' : 'assistant';
        const id = `anam:${message.id}`;
        const text =
          role === 'assistant'
            ? (this.chunks.get(id) ?? '') + message.content
            : withoutNoise(message.content);
        if (!text && message.content) {
          // Nothing but a noise mark: there is no text to show or to wait for.
          if (message.endOfSpeech) this.events.emit('noise', undefined);
          return;
        }
        if (role === 'assistant') {
          if (message.endOfSpeech) this.chunks.delete(id);
          else this.chunks.set(id, text);
        }
        this.events.emit('transcript', {
          id,
          role,
          text,
          final: message.endOfSpeech,
          interrupted: message.interrupted,
          provider: 'anam',
        });
        if (role === 'assistant')
          this.events.emit('speaking', { role, speaking: !message.endOfSpeech });
      },
    );
    this.installFrameFallback(context.videoEl);
    const ready = new Promise<void>((resolve) => {
      this.listen(client, 'VIDEO_PLAY_STARTED', () => {
        this.events.emit('videoFrame', undefined);
        resolve();
      });
      this.listen(client, 'VIDEO_STREAM_STARTED', () => {
        // The SDK emits this just before it assigns srcObject: play once it is attached.
        queueMicrotask(() => {
          if (this.isStopping() || !context.videoEl.srcObject) return;
          context.videoEl.play().catch((cause: unknown) => {
            if (this.isStopping()) return;
            if (cause instanceof DOMException && cause.name === 'NotAllowedError') {
              // Autoplay policy: the session asks for a gesture instead of failing over.
              this.events.emit('autoplayBlocked', undefined);
              resolve();
            }
            // Any other rejection (e.g. AbortError on a source change) is not success:
            // the first frame (VIDEO_PLAY_STARTED) must still arrive within start_timeout_ms.
          });
        });
      });
    });
    this.watchFrames(context.videoEl);
    if (context.micMuted) {
      // Muted or push-to-talk users send no audio before the session applies controls:
      // the SDK carries this state into the new session and disables the tracks it sends.
      context.micStream.getAudioTracks().forEach((track) => {
        track.enabled = false;
      });
      client.muteInputAudio();
    }
    this.idPoll = setInterval(() => {
      this.captureSessionId(client);
    }, 100);
    try {
      // The context stream is already this attempt's own clone, stopped in stop().
      await client.streamToVideoElement(context.videoEl.id, context.micStream);
    } finally {
      this.captureSessionId(client);
    }
    if (this.isStopping()) {
      // stop() ran while the engine session was being created, when the SDK cannot
      // tear it down yet. Tear it down now; the id above lets the server stop it too.
      await client.stopStreaming().catch(() => undefined);
      throw new Error('Adapter stopped during start');
    }
    await ready;
  }
  private installFrameFallback(video: HTMLVideoElement): void {
    if (typeof video.requestVideoFrameCallback === 'function') return;
    const pending = new Map<number, () => void>();
    this.frameFallback = pending;
    video.requestVideoFrameCallback = (callback) => {
      const id = ++this.nextFrameId;
      const tick = (): void => {
        video.removeEventListener('timeupdate', tick);
        pending.delete(id);
        callback(performance.now(), {} as VideoFrameCallbackMetadata);
      };
      pending.set(id, tick);
      video.addEventListener('timeupdate', tick);
      return id;
    };
    video.cancelVideoFrameCallback = (id) => {
      const tick = pending.get(id);
      if (tick) video.removeEventListener('timeupdate', tick);
      pending.delete(id);
    };
  }
  private watchFrames(video: HTMLVideoElement): void {
    if (typeof video.requestVideoFrameCallback === 'function') {
      const tick: VideoFrameRequestCallback = () => {
        this.events.emit('videoFrame', undefined);
        this.frameId = video.requestVideoFrameCallback(tick);
      };
      this.frameId = video.requestVideoFrameCallback(tick);
    } else {
      this.timeupdate = () => {
        this.events.emit('videoFrame', undefined);
      };
      video.addEventListener('timeupdate', this.timeupdate);
    }
  }
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.client) this.captureSessionId(this.client);
    if (this.idPoll !== undefined) clearInterval(this.idPoll);
    this.idPoll = undefined;
    if (this.context) {
      if (this.frameId !== undefined) this.context.videoEl.cancelVideoFrameCallback(this.frameId);
      if (this.timeupdate) this.context.videoEl.removeEventListener('timeupdate', this.timeupdate);
      for (const id of this.frameFallback?.keys() ?? [])
        this.context.videoEl.cancelVideoFrameCallback(id);
      if (this.frameFallback) {
        Reflect.deleteProperty(this.context.videoEl, 'requestVideoFrameCallback');
        Reflect.deleteProperty(this.context.videoEl, 'cancelVideoFrameCallback');
      }
    }
    for (const { event, callback } of this.listeners)
      this.client?.removeListener(event as never, callback as never);
    this.listeners = [];
    try {
      await this.client?.stopStreaming();
    } finally {
      this.context?.micStream.getTracks().forEach((track) => {
        track.stop();
      });
      this.client = undefined;
      this.context = undefined;
      this.chunks.clear();
      // A start still in flight may yet learn the provider session id; keep listeners
      // until it settles so that id still reaches the server for cleanup.
      const inFlight = this.startInFlight;
      if (inFlight)
        void inFlight.then(
          () => {
            this.events.clear();
          },
          () => {
            this.events.clear();
          },
        );
      else this.events.clear();
    }
  }
  setMicMuted(muted: boolean): void {
    if (muted) this.client?.muteInputAudio();
    else this.client?.unmuteInputAudio();
  }
  /**
   * Mute state is managed by the session; here Anam's turn detection follows the mode:
   * entering push to talk sends the grant's push-to-talk `voiceDetectionOptions` (turn skip
   * off), leaving it restores the hands-free set. Sent once the data channel is open;
   * repeated modes are not resent; without settings in the grant this does nothing.
   */
  setInputMode(mode: InputMode): void {
    this.desiredMode = mode;
    this.applyVoiceDetection();
  }
  private applyVoiceDetection(): void {
    const mode = this.desiredMode;
    const client = this.client;
    if (!mode || mode === this.appliedMode || !client || !this.channelOpen || this.stopping) return;
    const options = this.voiceSets[mode];
    if (!options) return;
    try {
      client.sendDataMessage(
        JSON.stringify({
          message_type: 'persona_config',
          data: { voiceDetectionOptions: options },
        }),
      );
      this.appliedMode = mode;
    } catch (cause) {
      // Best effort: the session goes on with the previous turn detection.
      this.logger.warn('anam.persona_config_failed', {
        mode,
        error_class: cause instanceof Error ? cause.name : 'unknown',
      });
    }
  }
  async setMicDevice(id: string): Promise<void> {
    await this.client?.changeAudioInputDevice(id);
  }
  setCameraEnabled(): { supported: boolean } {
    return { supported: false };
  }
  setCameraDevice(): void {
    /* Local preview only. */
  }
  interrupt(): void {
    this.client?.interruptPersona();
  }
  /** Send typed user input over the data channel (Anam `sendUserMessage`). */
  sendUserMessage(text: string): void {
    if (!this.client) throw new Error('Anam client is not started');
    // The Anam SDK silently drops a message when its data channel is not open: refuse
    // instead, so the turn is reported as failed and its commit is withdrawn.
    if (!this.channelOpen || this.closed || this.stopping)
      throw new PersonaError('anam_channel_closed', 'Anam data channel is not open', 'anam');
    this.client.sendUserMessage(text);
  }
  /** Speak text without the LLM (Anam `talk`, one request to its engine). */
  async say(text: string): Promise<void> {
    if (!this.client) throw new Error('Anam client is not started');
    await this.client.talk(text);
  }
}
