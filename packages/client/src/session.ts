import type { BrainMode, CameraPolicy, EndResult, SessionGrant, StopState } from './api';
import { Api, brainMode, cameraPolicy, endedForSilence } from './api';
import type { HeartbeatAnswer } from './api';
import type { AdapterFactory, ClientAdapter, FailureSignal } from './adapters/types';
import { Emitter } from './events';
import { PersonaError } from './errors';
import { QuietClock } from './quiet';
import { SayQueue, sayText } from './say';
import { liveMicrophone, microphoneNotReady, type DeviceManager } from './media';
import type { Clock } from './timers';
import { TranscriptStore } from './transcript';
import type { TranscriptEvent } from './transcript';
import { createLogger } from './logger';
import type { Logger } from './logger';
import { TurnController } from './turn';
import type { InputMode, TurnEvent } from './turn';
import type { ProviderName } from './providers';

/** Upper bound for applying controls (mode, mute, devices) to a freshly started provider. */
const CONTROL_TIMEOUT_MS = 5000;
/** Longest wait for a provider's opening greeting before push to talk becomes available. */
const GREETING_GATE_MS = 15000;
const HEARTBEAT_MS = 10000;
/** How long words of the application wait for the avatar to answer the user first. */
const ANSWER_WAIT_MS = 10000;
/** The same after a sound whose words, if any, have not arrived yet. */
const WORDS_WAIT_MS = 3000;
/** Waits before a line the avatar said is reported to the server again. */
const SAY_RETRY_MS = [1000, 4000];
/** State of a browser persona session. */
export type SessionState =
  | 'idle'
  | 'requesting_permissions'
  | 'connecting'
  | 'live'
  | 'failing_over'
  | 'needs_user_gesture'
  | 'ended'
  | 'error';
/** Nobody has spoken for a while (`idle`), somebody did again (`active`), or the server ended the call. */
export interface IdleEvent {
  state: 'idle' | 'active' | 'ended';
  /** Silence left before the server ends the call; null when it will not, or while active. */
  ends_in_seconds: number | null;
}
/** Events emitted by a persona session. */
export interface SessionEvents {
  state: SessionState;
  transcript: TranscriptEvent;
  failover: { from: string; to: string; reason: string; manual: boolean };
  /** The provider that is live now (first start, failover or manual switch). */
  provider: ProviderName;
  speaking: { role: 'user' | 'assistant'; speaking: boolean };
  /** Errors; `provider_warning` and `turn_*` codes are non-fatal (the session goes on). */
  error: PersonaError;
  /**
   * Push-to-talk turn progress: live caption, sending, accepted, committed, nothing heard,
   * discarded, failed.
   */
  turn: TurnEvent;
  /** Push to talk became available or unavailable (e.g. while an opening greeting plays). */
  talk: { available: boolean };
  /** Estimated latency from push-to-talk release to a provider's speech-onset signal. */
  metrics: {
    turn_id: string;
    release_to_first_audio_ms: number;
    /** Signal used for the estimate. */
    source?: ClientAdapter['speechOnsetSource'] | 'adapter_speaking_event';
  };
  /** Idle detection, when the server has it switched on for this persona. */
  idle: IdleEvent;
  /** The server's answer to ending the session: provider stop `confirmed` or `pending`. */
  end: EndResult;
}
/** A manual switch needs this much time left; the server refuses a later one. */
const MIN_SWITCH_MS = 30_000;
/**
 * Refusals the server sends before it stops the current provider, so the call can go on. After
 * any other failure the provider may already be stopped.
 */
const REJECTED_BEFORE_SWITCH = new Set([
  'stale_attempt',
  'provider_mismatch',
  'switch_limit_reached',
  'no_provider_left',
  'deadline_reached',
]);
/** One browser session, including provider failover and local controls. */
export class PersonaSession {
  private readonly events: Emitter<SessionEvents & { cameraSharing: boolean }>;
  private readonly transcript = new TranscriptStore();
  private readonly usedProviders = new Set<ProviderName>();
  private readonly videoEl: HTMLVideoElement;
  private readonly audioEl: HTMLAudioElement;
  private state: SessionState = 'idle';
  private adapter?: ClientAdapter;
  private attemptStream?: MediaStream;
  private queue: Promise<void> = Promise.resolve();
  private ended = false;
  private connecting?: Promise<void>;
  private holds = 0;
  private holdUnsupported = false;
  private sessionDeadline?: ReturnType<typeof setTimeout>;
  /** When the session's time is used up, on this browser's clock. */
  private endsAt?: number;
  private serverEnded = false;
  private endReason = 'user';
  private pagehideListening = true;
  private generation = 0;
  private latched = false;
  private pendingFailure?: FailureSignal;
  private watchdog?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setTimeout>;
  private heartbeatDeadline?: ReturnType<typeof setTimeout>;
  private heartbeatAbort?: AbortController;
  private heartbeatMs = HEARTBEAT_MS;
  /** Send another heartbeat as soon as the present one is answered. */
  private heartbeatAgain = false;
  /** How long nobody has spoken; the server decides what follows from it. */
  private readonly quiet: QuietClock;
  /** The server considers this call idle. */
  private idle = false;
  /** Words the application has the avatar say. */
  private readonly says: SayQueue;
  private cancelWait?: () => void;
  private failoverAbort?: AbortController;
  private lastFrame = 0;
  private attemptStarted = 0;
  private mode: 'hands_free' | 'push_to_talk';
  private micEnabled = true;
  private pttHeld = false;
  private cameraEnabled = false;
  private cameraShared = false;
  private removeCameraObserver?: () => void;
  private cameraAction = 0;
  private speaking = false;
  private autoplayBlocked = false;
  private devices: { mic?: string; camera?: string; speaker?: string } = {};
  /** Push-to-talk turn buffer and server mode/commit calls. */
  private readonly turns: TurnController;
  /** A delivered push-to-talk turn whose reply has not finished yet. */
  private awaitingReply = false;
  /** Highest provider transcript `seq` seen in the current attempt. */
  private lastSeq?: number;
  /** Per-session bearer capability; in memory only, never logged. */
  private clientToken?: string;
  /** Pending manual switch; concurrent requests share it instead of switching twice. */
  private switching?: Promise<void>;
  /** Push to talk is held back while the provider's opening greeting plays. */
  private greetingGate = false;
  private greetingTimer?: ReturnType<typeof setTimeout>;
  /** Last speaking state per role in this attempt; repeated states are not re-emitted. */
  private readonly speakingRoles = new Map<'user' | 'assistant', boolean>();
  /** A delivered turn waiting for the avatar's first audio (for `metrics`). */
  private awaitingAudio?: { turnId: string; releasedAt: number };
  /** The server's answer about the provider stop, once `/end` was answered. */
  private stopState: StopState = 'unknown';
  /** The first `end()` call's result; later calls share it. */
  private ending?: Promise<EndResult>;
  /**
   * The page is going away: become terminal synchronously (a restored page must not resume
   * obsolete work), invalidate any in-flight start, stop timers, release media and ask the
   * server to end the session with a beacon (keepalive fetch if the beacon is refused).
   */
  private readonly pagehide = (): void => {
    this.removePagehideListener();
    if (!this.serverEnded) this.sendEndBeacon();
    if (this.ended) return;
    this.beginLocalEnd();
    this.setState('ended');
    void this.enqueue(() => this.stopAdapter());
  };
  private sendEndBeacon(): void {
    void this.api.beacon(this.grant.session_id, this.clientToken).catch((cause: unknown) => {
      this.logger.warn('session.end_beacon_failed', { session_id: this.grant.session_id });
      this.events.emit('error', this.toError(cause));
    });
  }
  private beginLocalEnd(): void {
    this.ended = true;
    ++this.generation;
    this.stopHeartbeat();
    this.clearWatchdog();
    this.clearGreetingTimer();
    this.turns.dispose();
    this.says.dispose();
    this.failoverAbort?.abort();
    this.cancelWait?.();
    if (this.sessionDeadline !== undefined) this.clock.clearTimeout(this.sessionDeadline);
    document.removeEventListener('visibilitychange', this.visibilityChanged);
    this.cameraEnabled = false;
    this.setCameraSharing(false);
    this.releaseLocalMedia();
    this.videoEl.srcObject = null;
    this.audioEl.srcObject = null;
    this.videoEl.remove();
    this.audioEl.remove();
  }
  private readonly visibilityChanged = (): void => {
    this.lastFrame = this.clock.now();
  };
  private releaseLocalMedia(): void {
    this.media.stop();
    this.attemptStream?.getTracks().forEach((track) => {
      track.stop();
    });
  }
  private clearGreetingTimer(): void {
    if (this.greetingTimer) this.clock.clearTimeout(this.greetingTimer);
    this.greetingTimer = undefined;
  }
  /** Hold push to talk back (greeting playing) or release it; emits `talk` on change. */
  private setGreetingGate(closed: boolean): void {
    if (!closed) this.clearGreetingTimer();
    if (this.greetingGate === closed) return;
    this.greetingGate = closed;
    this.logger.debug('ptt.availability', {
      session_id: this.grant.session_id,
      available: !closed,
    });
    this.events.emit('talk', { available: !closed });
  }
  private clearWatchdog(): void {
    if (this.watchdog) this.clock.clearTimeout(this.watchdog);
    this.watchdog = undefined;
  }
  private removePagehideListener(): void {
    if (!this.pagehideListening) return;
    window.removeEventListener('pagehide', this.pagehide);
    this.pagehideListening = false;
  }
  constructor(
    private grant: SessionGrant,
    private readonly api: Api,
    private readonly factories: Partial<Record<ProviderName, AdapterFactory>>,
    private readonly media: DeviceManager,
    private readonly clock: Clock,
    container?: HTMLElement,
    private readonly logger: Logger = createLogger(),
    devices: { mic?: string; camera?: string; speaker?: string } = {},
    inputMode?: InputMode,
    /** A camera prepared before connecting is live: start with it on (unless the grant is `off`). */
    camera = false,
  ) {
    this.events = new Emitter(logger);
    this.mode = inputMode ?? grant.client_config.input_mode;
    this.cameraEnabled = camera && cameraPolicy(grant) !== 'off';
    this.devices = { ...devices };
    this.clientToken = grant.client_token;
    this.usedProviders.add(grant.provider);
    this.videoEl = document.createElement('video');
    this.videoEl.id = `psdk-video-${Math.random().toString(36).slice(2)}`;
    this.videoEl.autoplay = true;
    this.videoEl.playsInline = true;
    this.audioEl = document.createElement('audio');
    this.audioEl.autoplay = true;
    this.audioEl.hidden = true;
    (container ?? document.body).append(this.videoEl, this.audioEl);
    this.quiet = new QuietClock(() => clock.now());
    this.says = new SayQueue({
      clock,
      ready: () => this.state === 'live' && this.adapter !== undefined && this.quiet.isSilent(),
      send: async (text) => {
        if (!this.adapter?.say)
          throw new PersonaError('say_unsupported', 'This adapter cannot say given words');
        await this.adapter.say(text);
      },
      show: (id, text, final, interrupted) => {
        this.showLine(id, text, final, interrupted);
      },
      report: (body) => {
        this.reportLine(body);
      },
      failed: (cause) => {
        const code = cause instanceof PersonaError ? cause.code : 'say_failed';
        this.logger.warn('say.failed', { session_id: this.grant.session_id, code });
        this.events.emit(
          'error',
          new PersonaError(code, 'The avatar could not say it', this.grant.provider, cause),
        );
      },
    });
    this.turns = new TurnController(
      {
        clock,
        logger,
        post: (body, signal) =>
          this.api.turn(this.grant.session_id, body, signal, this.clientToken),
        holdStarted: (turnId) => {
          this.announceHold(turnId);
        },
        deliver: (text) => this.deliver(text),
        record: (text, turnId) => this.prepareTranscriptTurn(text, turnId),
        emitTurn: (event) => {
          if (['empty', 'discarded', 'failed'].includes(event.state)) {
            this.says.answered(); // nothing was sent, so nobody answers
            this.says.wake();
          }
          this.events.emit('turn', event);
        },
        emitError: (error) => {
          this.events.emit('error', error);
        },
        // A provider-hosted brain never receives committed turns.
        isReady: () =>
          !this.hosted() &&
          this.adapter !== undefined &&
          (this.state === 'live' || this.state === 'needs_user_gesture'),
        echoes: () => this.adapter?.echoesUserMessages === true,
        modeChanged: () => {
          void Promise.resolve(this.adapter?.setMicMuted(this.muted())).catch((cause: unknown) => {
            this.events.emit('error', this.toError(cause));
          });
        },
        delivered: (turnId, releasedAt) => {
          this.awaitingReply = true;
          this.awaitingAudio = { turnId, releasedAt };
        },
        validate: (text) => {
          this.adapter?.validateUserMessage?.(text);
        },
      },
      this.mode,
      grant.client_config.input_mode,
    );
    window.addEventListener('pagehide', this.pagehide);
    document.addEventListener('visibilitychange', this.visibilityChanged);
    if (devices.speaker) void this.setSpeakerDevice(devices.speaker).catch(() => undefined);
  }
  /**
   * Tell the server that new speech begins, so no late provider request gets the previous
   * answer. Best effort: a server before 0.4.3 refuses the action and is not asked again.
   */
  private announceHold(turnId: string): void {
    if (this.holdUnsupported || this.hosted()) return;
    this.api
      .turn(
        this.grant.session_id,
        { action: 'hold', turn_id: turnId, seq: ++this.holds },
        undefined,
        this.clientToken,
      )
      .catch((cause: unknown) => {
        if (cause instanceof PersonaError && cause.status === 422) this.holdUnsupported = true;
      });
  }
  /** Put a line of the application into the transcript, or replace its unfinished entry. */
  private showLine(id: string, text: string, final: boolean, interrupted: boolean): void {
    const attempt = this.grant.attempt;
    const turn: TranscriptEvent = {
      id: `say:${id}`,
      attempt,
      role: 'assistant',
      text,
      final,
      interrupted,
      provider: this.grant.provider,
      seq: this.lastSeq === undefined ? undefined : this.lastSeq + 0.5,
    };
    if (this.transcript.upsert(turn, attempt)) this.events.emit('transcript', turn);
  }
  /** Tell the server what the avatar said, so that the LLM knows it. Never fails the line. */
  private reportLine(body: { id: string; text?: string; ok?: boolean }, tries = 0): void {
    this.api.say(this.grant.session_id, body, this.clientToken).catch((cause: unknown) => {
      const status = cause instanceof PersonaError ? cause.status : undefined;
      const delay = SAY_RETRY_MS[tries];
      // The server hands out its own lines again until they are reported.
      const again = body.text !== undefined && (status === undefined || status >= 500);
      if (again && delay !== undefined && !this.ended) {
        this.clock.setTimeout(() => {
          if (!this.ended) this.reportLine(body, tries + 1);
        }, delay);
        return;
      }
      this.logger.warn('say.report_failed', {
        session_id: this.grant.session_id,
        status: status ?? null,
      });
    });
  }
  /** The user takes part in the conversation: the silence, if any, is over. */
  private userActive(): void {
    this.quiet.userActive();
    this.leaveIdle();
  }
  private leaveIdle(): void {
    if (!this.idle) return;
    this.idle = false;
    this.events.emit('idle', { state: 'active', ends_in_seconds: null });
    // The server may be about to end the call.
    this.heartbeatNow();
  }
  private setHeld(held: boolean): void {
    if (this.pttHeld === held) return;
    this.pttHeld = held;
    this.quiet.setHeld(held);
    // The microphone closes with the hold, so the provider may never report the end of the speech.
    if (!held) this.quiet.userSpeaking(false);
    this.leaveIdle();
    if (!held) this.says.expectAnswer(ANSWER_WAIT_MS);
    this.says.wake();
  }
  /** Send a committed turn to the live provider (the turn controller waits for one). */
  private async deliver(text: string): Promise<void> {
    const adapter = this.adapter;
    if (!adapter) throw new PersonaError('provider_unavailable', 'No live provider');
    await adapter.sendUserMessage(text);
  }
  /** The single user transcript entry of a committed push-to-talk turn. */
  private prepareTranscriptTurn(text: string, turnId: string): () => void {
    const attempt = this.grant.attempt;
    const turn: TranscriptEvent = {
      id: `ptt:${turnId}`,
      attempt,
      role: 'user',
      text,
      final: true,
      interrupted: false,
      provider: this.grant.provider,
      // Between the last provider turn and the reply the provider will number next.
      seq: this.lastSeq === undefined ? undefined : this.lastSeq + 0.5,
    };
    const insert = this.transcript.reserve(turn, attempt);
    return () => {
      if (insert()) this.events.emit('transcript', turn);
    };
  }
  /** Subscribe to a typed session event. */
  on<K extends keyof SessionEvents>(
    event: K,
    callback: (value: SessionEvents[K]) => void,
  ): () => void {
    return this.events.on(event, callback);
  }
  private setState(value: SessionState): void {
    this.state = value;
    this.logger.info('state.changed', {
      session_id: this.grant.session_id,
      provider: this.grant.provider,
      state: value,
    });
    this.quiet.setAway(value !== 'live' && value !== 'needs_user_gesture');
    this.events.emit('state', value);
    this.says.wake();
    if (value === 'error' || value === 'ended') this.stopHeartbeat();
    else if (value !== 'idle') this.scheduleHeartbeat();
  }
  private scheduleHeartbeat(): void {
    if (this.ended || this.isErrorState() || this.heartbeatTimer || this.heartbeatAbort) return;
    this.heartbeatTimer = this.clock.setTimeout(() => {
      this.heartbeatTimer = undefined;
      void this.sendHeartbeat();
    }, this.heartbeatMs);
  }
  private heartbeatNow(): void {
    if (this.heartbeatAbort) {
      this.heartbeatAgain = true;
      return;
    }
    if (this.heartbeatTimer) this.clock.clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    void this.sendHeartbeat();
  }
  /** `restarts`: what the quiet clock had counted when the heartbeat was sent. */
  private heartbeatAnswered(answer: HeartbeatAnswer, restarts: number): void {
    this.heartbeatMs = Math.min(answer.nextMs ?? HEARTBEAT_MS, HEARTBEAT_MS);
    if (this.ended) return;
    if (answer.idle && restarts !== this.quiet.restarts) {
      // Somebody spoke while the answer was on its way: tell the server before anything else.
      this.heartbeatAgain = true;
    } else if (answer.idle && !this.idle) {
      this.idle = true;
      this.events.emit('idle', {
        state: 'idle',
        ends_in_seconds: answer.idle.endsInSeconds,
      });
    } else if (!answer.idle && this.idle) {
      this.idle = false;
      this.events.emit('idle', { state: 'active', ends_in_seconds: null });
    }
    this.says.take(answer.say);
  }
  private async sendHeartbeat(): Promise<void> {
    if (this.ended || this.state === 'error' || this.state === 'ended') return;
    const controller = new AbortController();
    this.heartbeatAbort = controller;
    const restarts = this.quiet.restarts;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = this.clock.setTimeout(() => {
        this.heartbeatDeadline = undefined;
        controller.abort();
        reject(new PersonaError('heartbeat_timeout', 'Heartbeat timed out'));
      }, 8000);
      this.heartbeatDeadline = timeout;
    });
    try {
      const answer = await Promise.race([
        this.api.heartbeat(
          this.grant.session_id,
          controller.signal,
          this.clientToken,
          this.quiet.seconds(),
        ),
        deadline,
      ]);
      this.heartbeatAnswered(answer, restarts);
    } catch (cause) {
      if (cause instanceof PersonaError && [401, 404, 410].includes(cause.status ?? 0)) {
        this.serverEnded = true;
        this.removePagehideListener();
        if (endedForSilence(cause) && !this.isEnded())
          this.events.emit('idle', { state: 'ended', ends_in_seconds: 0 });
        void this.end();
        return;
      }
      if (!this.isEnded() && !this.isErrorState())
        this.logger.warn('heartbeat.failed', {
          session_id: this.grant.session_id,
          code: cause instanceof PersonaError ? cause.code : 'network_error',
        });
    } finally {
      if (timeout) this.clock.clearTimeout(timeout);
      if (this.heartbeatDeadline === timeout) this.heartbeatDeadline = undefined;
      if (this.heartbeatAbort === controller) this.heartbeatAbort = undefined;
      const again = this.heartbeatAgain;
      this.heartbeatAgain = false;
      if (again) this.heartbeatNow();
      else this.scheduleHeartbeat();
    }
  }
  private stopHeartbeat(): void {
    if (this.heartbeatTimer) this.clock.clearTimeout(this.heartbeatTimer);
    if (this.heartbeatDeadline) this.clock.clearTimeout(this.heartbeatDeadline);
    this.heartbeatTimer = undefined;
    this.heartbeatDeadline = undefined;
    this.heartbeatAbort?.abort();
    this.heartbeatAbort = undefined;
  }
  private isErrorState(): boolean {
    return this.state === 'error';
  }
  private isEnded(): boolean {
    return this.ended;
  }
  private isAttemptCancelled(token: number): boolean {
    return this.ended || token !== this.generation;
  }
  private isAutoplayBlocked(): boolean {
    return this.autoplayBlocked;
  }
  private takePendingFailure(): FailureSignal | undefined {
    const signal = this.pendingFailure;
    this.pendingFailure = undefined;
    return signal;
  }
  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }
  /** Begin the first provider attempt. */
  connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = this.enqueue(async () => {
      if (this.ended) return;
      if (!liveMicrophone(this.media.getStream())) throw microphoneNotReady();
      this.scheduleSessionDeadline();
      this.setState('connecting');
      await this.attempt();
    });
    return this.connecting;
  }
  private scheduleSessionDeadline(): void {
    if (this.sessionDeadline !== undefined) this.clock.clearTimeout(this.sessionDeadline);
    // Remaining seconds, never `deadline_at`: the visitor's clock may be wrong.
    const seconds = this.grant.max_session_seconds;
    this.endsAt = seconds === undefined ? undefined : this.clock.now() + seconds * 1000;
    if (seconds === undefined) return;
    this.sessionDeadline = this.clock.setTimeout(() => {
      this.endReason = 'max_session';
      void this.end().catch((cause: unknown) => {
        this.events.emit('error', this.toError(cause));
      });
    }, seconds * 1000);
  }
  private async attempt(): Promise<void> {
    if (this.ended) return;
    const token = ++this.generation;
    const attemptNumber = this.grant.attempt;
    this.attemptStarted = this.clock.now();
    this.latched = false;
    this.pendingFailure = undefined;
    this.autoplayBlocked = false;
    this.lastSeq = undefined;
    this.speakingRoles.clear();
    this.awaitingAudio = undefined;
    this.clearGreetingTimer();
    const provider = this.grant.provider;
    // One startup deadline spans adapter loading, connection and the first video frame.
    const startDeadline = this.attemptStarted + this.grant.client_config.start_timeout_ms;
    const startLeft = (): number => Math.max(0, startDeadline - this.clock.now());
    this.logger.info('provider.start.requested', {
      session_id: this.grant.session_id,
      provider,
      attempt: this.grant.attempt,
    });
    let adapter: ClientAdapter;
    try {
      const factory = this.factories[provider];
      const created = factory
        ? Promise.resolve(factory())
        : Promise.reject(
            new PersonaError('provider_unavailable', 'No adapter for this provider', provider),
          );
      const loading = created.then(async (loaded) => {
        if (this.ended || token !== this.generation) {
          await loaded.stop();
          throw new PersonaError('ended', 'Session ended');
        }
        return loaded;
      });
      adapter = await this.withTimeout(loading, startLeft(), 'start_timeout');
    } catch (cause) {
      if (this.isAttemptCancelled(token)) return;
      this.logger.warn('provider.start.failed', {
        session_id: this.grant.session_id,
        provider,
        error_class: cause instanceof Error ? cause.name : 'unknown',
      });
      await this.failover('start_failure', undefined, false, cause);
      return;
    }
    if (this.isAttemptCancelled(token)) {
      await adapter.stop();
      return;
    }
    this.adapter = adapter;
    if (!liveMicrophone(this.media.getStream())) {
      const error = microphoneNotReady();
      this.error(error.code, error.message);
      await this.closeFailedSession();
      return;
    }
    // On a greeting attempt of a provider that does not listen while greeting, push to
    // talk waits for the greeting to end (or GREETING_GATE_MS after the start).
    this.setGreetingGate(
      this.grant.client_config.greeting === true && adapter.greetsBeforeListening === true,
    );
    adapter.events.on('failure', (signal) => {
      if (this.isAttemptCancelled(token)) return;
      this.failure(signal);
    });
    adapter.events.on('warning', (warning) => {
      if (this.isAttemptCancelled(token)) return;
      // Non-fatal: logged and reported, the session continues.
      this.logger.warn('provider.warning', {
        session_id: this.grant.session_id,
        provider: warning.provider,
      });
      this.events.emit(
        'error',
        new PersonaError(
          'provider_warning',
          warning.detail ?? 'Provider warning',
          warning.provider,
        ),
      );
    });
    adapter.events.on('transcript', (event) => {
      if (this.isAttemptCancelled(token)) return;
      const turn = { ...event, attempt: attemptNumber };
      if (turn.seq !== undefined && (this.lastSeq === undefined || turn.seq > this.lastSeq))
        this.lastSeq = turn.seq;
      if (this.says.transcript(turn)) return;
      if (turn.role === 'assistant') {
        if (turn.final) this.awaitingReply = false;
        this.quiet.avatarWords();
      } else if (turn.text.trim()) {
        this.userActive();
        this.says.expectAnswer(ANSWER_WAIT_MS);
      }
      if (
        !this.hosted() &&
        this.turns.handleTranscript({
          ...turn,
          id: JSON.stringify([attemptNumber, turn.provider, turn.id]),
        })
      )
        return;
      if (this.transcript.upsert(turn, attemptNumber)) this.events.emit('transcript', turn);
    });
    adapter.events.on('noise', () => {
      if (this.isAttemptCancelled(token)) return;
      this.says.answered();
      if (!this.hosted()) this.turns.handleNoise();
      this.says.wake();
    });
    adapter.events.on('speaking', (value) => {
      if (this.isAttemptCancelled(token)) return;
      if (this.speakingRoles.get(value.role) === value.speaking) return;
      this.speakingRoles.set(value.role, value.speaking);
      if (value.role === 'assistant') {
        this.speaking = value.speaking;
        const said = this.says.avatar(value.speaking);
        // An answer means that the user has finished, also when the provider never says so.
        if (value.speaking && !said) this.quiet.userSpeaking(false);
        this.quiet.avatarSpeaking(value.speaking, said);
        if (value.speaking && !said) this.says.answered();
        if (!value.speaking) this.setGreetingGate(false);
        else this.reportFirstAudio(adapter.speechOnsetSource);
      } else {
        // A muted microphone hears nobody, whatever the provider still reports.
        this.quiet.userSpeaking(value.speaking && !this.muted());
        if (!value.speaking) this.says.expectAnswer(WORDS_WAIT_MS);
        if (!this.hosted()) this.turns.handleSpeech(value.speaking);
      }
      this.events.emit('speaking', value);
      this.says.wake();
    });
    adapter.events.on('providerSessionId', (id) => {
      // Not tied to this attempt: a late id (after stop/failover/end) must still reach
      // the server, which verifies ownership and stops that provider session.
      this.reportProviderSession(provider, id);
    });
    this.removeCameraObserver = adapter.onCameraSharing?.((shared) => {
      if (!this.isAttemptCancelled(token))
        this.setCameraSharing(shared && this.cameraEnabled && this.sendsCamera());
    });
    adapter.events.on('videoFrame', () => {
      if (this.isAttemptCancelled(token)) return;
      this.lastFrame = this.clock.now();
    });
    adapter.events.on('autoplayBlocked', () => {
      if (this.isAttemptCancelled(token)) return;
      this.autoplayBlocked = true;
      if (this.state === 'live') this.setState('needs_user_gesture');
    });
    const context = {
      videoEl: this.videoEl,
      audioEl: this.audioEl,
      micStream: this.media.clone(),
      inputMode: this.mode,
      micMuted: this.muted(),
      cameraEnabled: this.cameraEnabled,
      cameraToProvider: this.sendsCamera(),
      devices: this.devices,
      ptt: this.grant.client_config.ptt,
    };
    this.attemptStream = context.micStream;
    try {
      const starting = adapter.start(this.grant.credentials, context);
      if (this.isErrorState()) {
        void starting.catch((cause: unknown) => {
          this.events.emit('error', this.toError(cause));
        });
        await this.closeFailedSession();
        return;
      }
      const earlyFailure = this.takePendingFailure();
      if (earlyFailure) {
        void starting.catch((cause: unknown) => {
          this.events.emit('error', this.toError(cause));
        });
        await this.failover(earlyFailure.kind);
        return;
      }
      await this.withTimeout(starting, startLeft(), 'start_timeout');
      if (this.isAttemptCancelled(token) || this.isErrorState()) return;
      await this.withTimeout(this.applyControls(adapter), CONTROL_TIMEOUT_MS, 'control_timeout');
      if (this.isAttemptCancelled(token) || this.isErrorState()) return;
      if (!liveMicrophone(this.media.getStream())) {
        const error = microphoneNotReady();
        this.error(error.code, error.message);
        await this.closeFailedSession();
        return;
      }
      const lateFailure = this.takePendingFailure();
      if (lateFailure) {
        await this.failover(lateFailure.kind);
        return;
      }
      // Words of the application wait for a greeting that has not begun yet.
      if (this.grant.client_config.greeting && !this.speakingRoles.has('assistant'))
        this.says.expectAnswer(GREETING_GATE_MS);
      this.setState(this.isAutoplayBlocked() ? 'needs_user_gesture' : 'live');
      this.logger.info('provider.start.ok', {
        session_id: this.grant.session_id,
        provider,
        attempt: this.grant.attempt,
      });
      this.events.emit('provider', provider);
      if (this.greetingGate)
        this.greetingTimer = this.clock.setTimeout(() => {
          this.greetingTimer = undefined;
          this.setGreetingGate(false);
        }, GREETING_GATE_MS);
      this.lastFrame = this.clock.now();
      if (!this.isAutoplayBlocked()) this.scheduleStall(token);
      if (!this.hosted()) {
        // The server gate follows the session's mode; tell it again for every live provider.
        void this.turns.syncMode(true);
        // Turns finished while no provider was live are committed and sent now.
        this.turns.resume();
      }
    } catch (cause) {
      if (this.isAttemptCancelled(token)) return;
      this.logger.warn('provider.start.failed', {
        session_id: this.grant.session_id,
        provider,
        error_class: cause instanceof Error ? cause.name : 'unknown',
      });
      if (this.isErrorState()) {
        await this.closeFailedSession();
        return;
      }
      const failed = this.takePendingFailure();
      if (failed) {
        await this.failover(failed.kind);
        return;
      }
      await this.failover('start_failure', undefined, false, cause);
    }
  }
  /** First avatar speech after a delivered turn: report release-to-first-audio latency. */
  private reportFirstAudio(
    source: SessionEvents['metrics']['source'] = 'adapter_speaking_event',
  ): void {
    const pending = this.awaitingAudio;
    if (!pending) return;
    this.awaitingAudio = undefined;
    const metrics = {
      turn_id: pending.turnId,
      source,
      release_to_first_audio_ms: Math.max(0, this.clock.now() - pending.releasedAt),
    };
    this.logger.info('ptt.first_audio', { session_id: this.grant.session_id, ...metrics });
    this.events.emit('metrics', metrics);
  }
  private async applyControls(adapter: ClientAdapter): Promise<void> {
    await adapter.setInputMode(this.mode);
    await adapter.setMicMuted(this.muted());
    if (this.devices.camera) await adapter.setCameraDevice(this.devices.camera);
    await adapter.setCameraEnabled(this.cameraEnabled && this.sendsCamera());
  }
  /** True when this attempt's replies come from an LLM hosted by the provider. */
  private hosted(): boolean {
    return brainMode(this.grant) === 'provider';
  }
  /** True when this attempt may send the user's camera to the provider. */
  private sendsCamera(): boolean {
    return cameraPolicy(this.grant) !== 'off' && this.grant.client_config.camera_to_provider;
  }
  /**
   * Apply a new attempt's grant settings that differ from the previous attempt: a brain
   * change drops the push-to-talk hold (words buffered for one brain never reach another), and an
   * attempt without a camera stops the local camera.
   */
  private adoptAttempt(previous: SessionGrant): void {
    if (brainMode(previous) !== brainMode(this.grant)) {
      this.logger.info('ptt.brain_changed', {
        session_id: this.grant.session_id,
        brain_mode: brainMode(this.grant),
      });
      this.setHeld(false);
      this.turns.reset();
    }
    this.turns.applyGrantMode(this.grant.client_config.input_mode);
    const camera = cameraPolicy(this.grant);
    if (camera === 'off') {
      this.cameraEnabled = false;
      this.media.stopCamera();
    } else if (camera === 'required' && !this.cameraEnabled) {
      this.logger.warn('camera.required_unavailable', {
        session_id: this.grant.session_id,
        provider: this.grant.provider,
      });
    }
  }
  /** Await `promise` with a deadline; end() rejects it at once via `cancelWait`. */
  private withTimeout<T>(promise: Promise<T>, ms: number, code: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.clock.setTimeout(() => {
        this.cancelWait = undefined;
        reject(new PersonaError(code, code));
      }, ms);
      const clear = (): void => {
        this.clock.clearTimeout(id);
      };
      const cancel = (): void => {
        clear();
        this.cancelWait = undefined;
        reject(new PersonaError('ended', 'Session ended'));
      };
      this.cancelWait = cancel;
      promise.then(
        (value) => {
          clear();
          if (this.cancelWait === cancel) this.cancelWait = undefined;
          resolve(value);
        },
        (cause: unknown) => {
          clear();
          if (this.cancelWait === cancel) this.cancelWait = undefined;
          reject(
            cause instanceof Error
              ? cause
              : new PersonaError('provider_error', 'Provider failed', this.grant.provider, cause),
          );
        },
      );
    });
  }
  private scheduleStall(token: number): void {
    if (this.watchdog) return;
    this.watchdog = this.clock.setTimeout(
      () => {
        this.watchdog = undefined;
        if (
          !this.ended &&
          token === this.generation &&
          this.state === 'live' &&
          !document.hidden &&
          this.clock.now() - this.lastFrame >= this.grant.client_config.media_stall_ms
        ) {
          this.failure({ provider: this.grant.provider, kind: 'media_stall' });
        } else if (!this.ended && token === this.generation && this.state === 'live') {
          this.scheduleStall(token);
        }
      },
      Math.max(1, this.grant.client_config.media_stall_ms / 2),
    );
  }
  private failure(signal: FailureSignal): void {
    if (this.ended || this.latched || signal.provider !== this.grant.provider) return;
    this.logger.warn('adapter.failure', {
      session_id: this.grant.session_id,
      provider: signal.provider,
      reason: signal.kind,
    });
    if (
      signal.kind === 'mic_permission_denied' ||
      signal.kind === 'CONNECTION_CLOSED_CODE_MICROPHONE_PERMISSION_DENIED'
    ) {
      this.latched = true;
      const connecting = this.state === 'connecting';
      this.error('mic_permission_denied', 'Microphone permission denied');
      if (connecting) this.cancelWait?.();
      else void this.enqueue(() => this.closeFailedSession());
      return;
    }
    if (signal.kind === 'CONNECTION_CLOSED_CODE_NORMAL') return;
    if (
      signal.kind === 'CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION' &&
      this.attemptAllowanceSeconds() !== undefined &&
      this.clock.now() - this.attemptStarted >= ((this.attemptAllowanceSeconds() ?? 0) - 5) * 1000
    ) {
      this.endReason = 'max_session';
      void this.end();
      return;
    }
    this.latched = true;
    if (this.state === 'connecting') {
      this.pendingFailure = signal;
      this.cancelWait?.();
      return;
    }
    void this.enqueue(() => this.failover(signal.kind, undefined, false));
  }
  /** Seconds this provider attempt may run, from the grant (server-capped). */
  private attemptAllowanceSeconds(): number | undefined {
    return this.grant.max_session_seconds ?? this.grant.client_config.max_session_seconds;
  }
  /**
   * Report a provider session id to the server, retrying transient failures (network, 5xx)
   * with bounded backoff. 4xx answers are final: 403 means the server could not verify the
   * id as ours, which is logged, never shown to the user as a call failure.
   */
  private reportProviderSession(provider: ProviderName, id: string, tryNumber = 0): void {
    // Anam may not list a just-created session for a few seconds (live finding), so retry ~15 s.
    const delays = [500, 1000, 2000, 4000, 8000];
    const request = this.api.providerSession(this.grant.session_id, provider, id, this.clientToken);
    request.catch((cause: unknown) => {
      const status = cause instanceof PersonaError ? cause.status : undefined;
      const transient = status === undefined || status >= 500 || status === 429;
      const delay = delays[tryNumber];
      if (transient && delay !== undefined) {
        this.clock.setTimeout(() => {
          this.reportProviderSession(provider, id, tryNumber + 1);
        }, delay);
        return;
      }
      this.logger.warn('provider_session.report_failed', {
        session_id: this.grant.session_id,
        provider,
        status: status ?? null,
      });
    });
  }
  private async stopAdapter(): Promise<void> {
    // Reset the handle too: the next live attempt must get its own stall watchdog.
    this.clearWatchdog();
    this.clearGreetingTimer();
    const adapter = this.adapter;
    this.adapter = undefined;
    this.says.cut();
    this.quiet.userSpeaking(false);
    this.quiet.avatarSpeaking(false);
    this.removeCameraObserver?.();
    this.removeCameraObserver = undefined;
    this.setCameraSharing(false);
    if (!adapter) return;
    this.logger.info('provider.stop.requested', {
      session_id: this.grant.session_id,
      provider: this.grant.provider,
    });
    try {
      await this.withTimeout(adapter.stop(), 3000, 'stop_timeout');
      this.logger.info('provider.stop.ok', {
        session_id: this.grant.session_id,
        provider: this.grant.provider,
      });
    } catch (cause) {
      this.logger.error('provider.stop.failed', {
        session_id: this.grant.session_id,
        provider: this.grant.provider,
        error_class: cause instanceof Error ? cause.name : 'unknown',
      });
      this.events.emit('error', this.toError(cause));
    } finally {
      this.attemptStream?.getTracks().forEach((track) => {
        track.stop();
      });
      this.attemptStream = undefined;
    }
  }
  /** Ask the server to end the session, bounded so a hung request cannot block cleanup. */
  private async endOnServer(reason: string): Promise<void> {
    if (this.serverEnded) return;
    const result = await this.api
      .end(this.grant.session_id, this.clientToken, this.clock)
      .catch((cause: unknown) => {
        if (this.pagehideListening) {
          this.removePagehideListener();
          this.sendEndBeacon();
        }
        throw cause;
      });
    this.serverEnded = true;
    this.removePagehideListener();
    this.stopState = result.stop;
    this.logger.info('session.ended', {
      session_id: this.grant.session_id,
      provider: this.grant.provider,
      reason,
      stop: result.stop,
    });
    // `pending`: the server keeps retrying the provider stop; it is not confirmed yet.
    this.events.emit('end', { stop: result.stop });
  }
  private async closeFailedSession(): Promise<void> {
    if (this.isEnded()) return;
    this.beginLocalEnd();
    await Promise.all([
      this.stopAdapter(),
      this.endOnServer('error').catch((cause: unknown) => {
        this.events.emit('error', this.toError(cause));
      }),
    ]);
  }
  private async failover(
    reason: string,
    target?: string,
    manual = false,
    cause?: unknown,
  ): Promise<void> {
    if (this.ended || this.state === 'error') return;
    this.latched = true;
    const from = this.grant.provider;
    this.logger.warn('failover.triggered', {
      session_id: this.grant.session_id,
      provider: from,
      reason,
      manual,
    });
    if (!manual) {
      this.setState('failing_over');
      ++this.generation;
      await this.stopAdapter();
      if (this.isEnded()) return;
    }
    let transitioned = false;
    const abort = new AbortController();
    try {
      this.failoverAbort = abort;
      const next = await this.withTimeout(
        this.api.failover(
          this.grant.session_id,
          from,
          reason,
          target,
          abort.signal,
          this.clientToken,
          this.grant.attempt,
        ),
        30000,
        'server_timeout',
      );
      if (this.failoverAbort === abort) this.failoverAbort = undefined;
      if (this.isEnded()) return;
      transitioned = true;
      if (manual) {
        this.setState('failing_over');
        ++this.generation;
        await this.stopAdapter();
        if (this.isEnded()) return;
      }
      const previous = this.grant;
      if (manual) this.userActive();
      this.grant = next;
      this.scheduleSessionDeadline();
      this.adoptAttempt(previous);
      this.clientToken = next.client_token ?? this.clientToken;
      this.usedProviders.add(next.provider);
      this.events.emit('failover', { from, to: next.provider, reason, manual });
      this.setState('connecting');
      await this.attempt();
      if (this.state === 'live' || this.state === 'needs_user_gesture')
        this.logger.info('failover.completed', {
          session_id: this.grant.session_id,
          provider: next.provider,
          attempt: next.attempt,
        });
    } catch (error) {
      if (
        manual &&
        !transitioned &&
        !this.isEnded() &&
        error instanceof PersonaError &&
        REJECTED_BEFORE_SWITCH.has(error.code)
      ) {
        this.latched = false;
        this.events.emit('error', error);
        throw error;
      }
      if (
        error instanceof PersonaError &&
        (error.code === 'deadline_reached' || error.code === 'switch_out_of_time') &&
        !this.isEnded()
      ) {
        // The session's time is used up: end normally instead of reporting a failure.
        this.endReason = 'max_session';
        void this.end();
        return;
      }
      if (!this.isEnded()) {
        this.error(
          error instanceof PersonaError ? error.code : 'server_error',
          'Failover failed',
          error ?? cause,
        );
        try {
          await this.closeFailedSession();
        } catch (cleanupCause) {
          this.events.emit('error', this.toError(cleanupCause));
        }
      }
    } finally {
      abort.abort();
      this.failoverAbort = undefined;
    }
  }
  private toError(cause: unknown): PersonaError {
    return cause instanceof PersonaError
      ? cause
      : new PersonaError('provider_error', 'Provider failed', this.grant.provider, cause);
  }
  private error(code: string, message: string, cause?: unknown): PersonaError {
    const error = new PersonaError(code, message, this.grant.provider, cause);
    this.setState('error');
    this.events.emit('error', error);
    return error;
  }
  /** Mic off, a mode change not yet confirmed by the server, or push to talk not held. */
  private muted(): boolean {
    return (
      !this.micEnabled ||
      (!this.hosted() && this.turns.isTransitioning()) ||
      (this.mode === 'push_to_talk' && !this.pttHeld)
    );
  }
  /** Providers a manual switch may move to: every known provider except the active one. */
  private switchTargets(): ProviderName[] {
    return [...new Set([...this.grant.remaining, ...this.usedProviders])].filter(
      (provider) => provider !== this.grant.provider,
    );
  }
  /**
   * Switch to the next provider or a named target. Concurrent calls share one switch. The
   * target is validated before the working provider is torn down; an impossible switch
   * rejects and leaves the current provider running.
   */
  switchProvider(target?: ProviderName): Promise<void> {
    if (this.switching) return this.switching;
    const run = this.enqueue(async () => {
      if (this.ended || this.state === 'error') return;
      const targets = this.switchTargets();
      if (target === undefined ? targets.length === 0 : !targets.includes(target)) {
        this.logger.warn('failover.manual_rejected', {
          session_id: this.grant.session_id,
          provider: this.grant.provider,
          target: target ?? null,
        });
        throw new PersonaError(
          target === undefined ? 'no_provider_left' : 'provider_unavailable',
          'No provider is available to switch to',
          this.grant.provider,
        );
      }
      if (this.endsAt !== undefined && this.endsAt - this.clock.now() < MIN_SWITCH_MS)
        throw new PersonaError(
          'deadline_reached',
          'Too little time is left to switch provider',
          this.grant.provider,
        );
      await this.failover('manual', target, true);
    });
    this.switching = run;
    const clear = (): void => {
      if (this.switching === run) this.switching = undefined;
    };
    run.then(clear, clear);
    return run;
  }
  /** Change between hands free and push to talk. */
  async setInputMode(mode: 'hands_free' | 'push_to_talk'): Promise<void> {
    if (this.mode === mode) return;
    this.mode = mode;
    this.setHeld(false);
    // Commits an active hold first, then tells the server (never rejects; failures are events).
    // A provider-hosted brain has no server turn gate: the mode applies locally.
    const hosted = this.hosted();
    const synced = this.turns.setMode(mode, !hosted);
    if (!hosted) await this.adapter?.setMicMuted(this.muted());
    await synced;
    if (this.ended || this.mode !== mode) return;
    await this.adapter?.setInputMode(mode);
    await this.adapter?.setMicMuted(this.muted());
  }
  /**
   * Press or release push to talk; repeated state is ignored. With the SDK brain, the
   * provider's user transcript is buffered while held and committed as one user message on
   * release (see `turn` events). With a provider-hosted brain (`getBrainMode() === "provider"`)
   * push to talk only opens the microphone while held and closes it on release: the hosted
   * LLM hears the speech directly and may reply on a pause during the hold.
   * Returns false when a press is refused: push to talk is not selected, the avatar is still
   * greeting, or the server has not confirmed push to talk yet (the mic then stays muted).
   */
  pushToTalk(pressed: boolean): boolean {
    if (this.ended || this.mode !== 'push_to_talk') return false;
    if (this.pttHeld === pressed) return true;
    if (pressed && this.greetingGate) {
      // The provider is still greeting and not listening yet (see `canTalk`).
      this.logger.debug('ptt.hold_unavailable', { session_id: this.grant.session_id });
      return false;
    }
    if (this.hosted()) {
      // Only the microphone is gated: there is no turn to buffer, commit or send.
      if (pressed && this.speaking) this.adapter?.interrupt();
      this.setHeld(pressed);
      void this.adapter?.setMicMuted(this.muted());
      return true;
    }
    if (pressed) {
      if (!this.turns.canHold()) {
        this.logger.warn('ptt.hold_rejected', { session_id: this.grant.session_id });
        return false;
      }
      // A reply to an earlier turn must not start (or go on) during this hold.
      if (this.speaking || this.awaitingReply) this.adapter?.interrupt();
      this.awaitingReply = false;
      this.awaitingAudio = undefined;
      this.turns.press();
    }
    this.setHeld(pressed);
    void this.adapter?.setMicMuted(this.muted());
    if (!pressed) {
      this.turns.release();
      this.turns.resume();
    }
    return true;
  }
  /**
   * Cancel the current push-to-talk hold (held, or released and still settling): the mic
   * closes, the buffered words are dropped, nothing is committed or sent, and
   * `turn {state:"discarded"}` is emitted. Returns false when there was no hold to cancel.
   */
  cancelTalk(): boolean {
    const held = this.pttHeld;
    this.setHeld(false);
    if (held) void this.adapter?.setMicMuted(this.muted());
    return this.hosted() ? held : this.turns.discard();
  }
  /**
   * False while push to talk is unavailable because the provider's opening greeting is
   * still playing (Tavus greeting attempts, at most 15 s after start); see the `talk` event.
   */
  get canTalk(): boolean {
    return !this.greetingGate;
  }
  /** Enable or disable the microphone. */
  async setMicEnabled(enabled: boolean): Promise<void> {
    this.micEnabled = enabled;
    if (!enabled) this.quiet.userSpeaking(false);
    this.says.wake();
    await this.adapter?.setMicMuted(this.muted());
  }
  /**
   * Enable or disable the local camera, and the provider camera when the attempt allows it.
   * While the attempt's camera policy is `off` the camera is never opened: enabling resolves
   * `{ supported: false }`.
   */
  async setCameraEnabled(enabled: boolean): Promise<{ supported: boolean }> {
    if (this.ended) return { supported: false };
    if (enabled && cameraPolicy(this.grant) === 'off') return { supported: false };
    const action = ++this.cameraAction;
    if (enabled) await this.media.requestCamera(this.devices.camera);
    else this.media.stopCamera();
    if (action !== this.cameraAction || this.isEnded()) return { supported: false };
    this.cameraEnabled = enabled;
    if (!enabled) this.setCameraSharing(false);
    return (
      (await this.adapter?.setCameraEnabled(enabled && this.sendsCamera())) ?? { supported: false }
    );
  }
  private setCameraSharing(shared: boolean): void {
    if (this.cameraShared === shared) return;
    this.cameraShared = shared;
    this.events.emit('cameraSharing', shared);
  }
  /** Select a microphone. */
  async setMicDevice(id: string): Promise<void> {
    this.devices.mic = id;
    await this.media.setMicDevice(id);
    // Providers need a real id: '' (the default) is the device the browser has just opened.
    const chosen = id || this.media.deviceId('audio');
    if (chosen) await this.adapter?.setMicDevice(chosen);
  }
  /** Select a camera. */
  async setCameraDevice(id: string): Promise<void> {
    this.devices.camera = id;
    if (this.cameraEnabled) await this.media.requestCamera(id, true);
    const chosen = id || (this.cameraEnabled ? this.media.deviceId('video') : undefined);
    if (chosen) await this.adapter?.setCameraDevice(chosen);
  }
  /** Select an output speaker when supported by the browser. */
  async setSpeakerDevice(id: string): Promise<void> {
    this.devices.speaker = id;
    if ('setSinkId' in this.audioEl) await this.audioEl.setSinkId(id);
    if ('setSinkId' in this.videoEl) await this.videoEl.setSinkId(id);
  }
  /** Interrupt avatar speech. */
  interrupt(): void {
    this.adapter?.interrupt();
  }
  /**
   * Have the avatar say exactly these words; the LLM is not asked, but knows them afterwards.
   * They are spoken once nobody else is speaking, in the order of the calls. Call `interrupt()`
   * first to cut the avatar off. Resolves true once the provider took them, and false when the
   * call ended first or the provider refused them (also reported as an `error` event). Rejects
   * with `say_empty` or `say_too_long` (above 1,000 characters).
   */
  async say(text: string): Promise<boolean> {
    return this.says.add(sayText(text));
  }
  /** Resume playback after a browser gesture. */
  async resumeAudio(): Promise<void> {
    const token = this.generation;
    if (this.isAttemptCancelled(token)) return;
    try {
      await Promise.all([
        this.videoEl.play(),
        this.audioEl.srcObject ? this.audioEl.play() : undefined,
      ]);
      if (this.isAttemptCancelled(token)) return;
      this.autoplayBlocked = false;
      if (this.state === 'needs_user_gesture') {
        this.setState('live');
        this.lastFrame = this.clock.now();
        this.scheduleStall(this.generation);
      }
    } catch (cause) {
      if (this.isAttemptCancelled(token)) return;
      this.setState('needs_user_gesture');
      this.events.emit(
        'error',
        new PersonaError(
          'autoplay_blocked',
          'Browser blocked playback',
          this.grant.provider,
          cause,
        ),
      );
    }
  }
  /**
   * End this session and stop the server provider session. Resolves with the server's
   * answer: `stop: "confirmed"` (provider stop confirmed), `"pending"` (the server is still
   * retrying the stop) or `"unknown"` (the server did not say). Also emitted as `end`.
   * Repeated calls share the first call's result.
   */
  end(): Promise<EndResult> {
    if (this.ending) return this.ending;
    if (this.ended) return this.queue.then(() => ({ stop: this.stopState }));
    this.beginLocalEnd();
    const server = this.endOnServer(this.endReason);
    const local = this.enqueue(async () => {
      await this.stopAdapter();
      this.setState('ended');
    });
    this.ending = Promise.allSettled([server, local]).then(([result]) => {
      if (result.status === 'rejected') throw this.toError(result.reason);
      return { stop: this.stopState };
    });
    return this.ending;
  }
  /** Whether the server confirmed the provider stop (`unknown` until `/end` is answered). */
  getStopState(): StopState {
    return this.stopState;
  }
  /** Server session id, shared by every provider attempt in this call. */
  get id(): string {
    return this.grant.session_id;
  }
  /** Providers the server may still fail over to (the grant's `remaining`, in order). */
  getRemainingProviders(): ProviderName[] {
    return [...this.grant.remaining];
  }
  /**
   * Brain of the current attempt: `sdk` (push to talk commits whole turns) or `provider`
   * (an LLM hosted by the provider; push to talk only mutes and unmutes the microphone).
   * May change on failover.
   */
  getBrainMode(): BrainMode {
    return brainMode(this.grant);
  }
  /** Camera policy of the current attempt (`off`, `optional` or `required`); may change on failover. */
  getCameraPolicy(): CameraPolicy {
    return cameraPolicy(this.grant);
  }
  /** Whether the local camera is on in this session. */
  isCameraEnabled(): boolean {
    return this.cameraEnabled;
  }
  /** Observe when the active adapter starts or stops sending the camera. */
  onCameraSharing(callback: (shared: boolean) => void): () => void {
    return this.events.on('cameraSharing', callback);
  }
  /** Whether the active adapter is sending the local camera track. */
  isCameraShared(): boolean {
    return this.cameraShared;
  }
  /** Current input mode (from the grant until `setInputMode` changes it). */
  getInputMode(): 'hands_free' | 'push_to_talk' {
    return this.mode;
  }
  /** Current session state. */
  getState(): SessionState {
    return this.state;
  }
  /** All received transcript turns. */
  getTranscript(): TranscriptEvent[] {
    return this.transcript.all();
  }
  /** Active provider. */
  getActiveProvider(): ProviderName {
    return this.grant.provider;
  }
  /** SDK owned media streams. */
  getMediaStreams(): {
    microphone?: MediaStream;
    avatarVideo?: MediaStream;
    avatarAudio?: MediaStream;
  } {
    return {
      microphone: this.media.getStream(),
      avatarVideo:
        this.videoEl.srcObject instanceof MediaStream ? this.videoEl.srcObject : undefined,
      avatarAudio:
        this.audioEl.srcObject instanceof MediaStream ? this.audioEl.srcObject : undefined,
    };
  }
}
