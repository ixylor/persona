/** Sessions, transcripts, events and what a brain gets. */
import { randomBytes } from 'node:crypto';
import { monotonic } from './async';
import type { PerceptionItem } from './marker';
import type { BrainMode, CameraMode, InputMode, Persona, ProviderName } from './persona';

/** Returns the current time. Replace it in tests. */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();

/** Seconds from one time to a later one. */
export function secondsBetween(from: Date, to: Date): number {
  return (to.getTime() - from.getTime()) / 1000;
}

export function addSeconds(time: Date, seconds: number): Date {
  return new Date(time.getTime() + seconds * 1000);
}

/** One finished turn of a conversation. */
export interface TranscriptTurn {
  role: 'user' | 'assistant';
  text: string;
  provider: ProviderName;
  /**
   * `brain`: went through this server. `client`: reported by the browser, untrusted. `provider`:
   * read from the provider afterwards.
   */
  source: 'brain' | 'client' | 'provider';
  interrupted: boolean;
  ts: Date;
  /** `source: 'provider'` only: the provider's own timing fields, as it reported them. */
  providerMeta: Record<string, unknown> | null;
  /**
   * Set when the application had the avatar say these words, with `server.say` or in the browser
   * (untrusted). `provider` marks Anam's notice that the user is silent, which nobody said.
   */
  saidBy: 'server' | 'browser' | 'provider' | null;
  /** Recognises a turn that is delivered again. A store has to keep it. */
  deliveryId: string | null;
}

export function transcriptTurn(
  turn: Pick<TranscriptTurn, 'role' | 'text' | 'provider' | 'source'> & Partial<TranscriptTurn>,
): TranscriptTurn {
  return {
    interrupted: false,
    ts: new Date(),
    providerMeta: null,
    saidBy: null,
    deliveryId: null,
    ...turn,
  };
}

/** Whether a provider call is stopped. `pending` and `failed` stops are tried again. */
export type StopState = 'none' | 'pending' | 'confirmed' | 'failed' | 'abandoned';

/** One provider call of a session. */
export interface Attempt {
  provider: ProviderName;
  providerSessionId: string | null;
  startedAt: Date;
  /** Set once the provider confirmed the stop, or the call can no longer exist. */
  endedAt: Date | null;
  endReason: string | null;
  stopState: StopState;
  /** Random id in this attempt's provider marker, which ties a provider call to it. */
  key: string;
  /** True once the provider answered the start with credentials. */
  created: boolean;
}

export function newAttempt(provider: ProviderName, startedAt: Date): Attempt {
  return {
    provider,
    providerSessionId: null,
    startedAt,
    endedAt: null,
    endReason: null,
    stopState: 'none',
    key: randomBytes(6).toString('hex'),
    created: false,
  };
}

/** A push-to-talk turn the browser committed: the hash of its text, usable once. */
export interface PendingCommit {
  turnId: string;
  textSha256: string;
  expiresAt: Date;
  receivedAt: Date | null;
  attemptKey: string | null;
}

/** Words from `server.say` that the browser has not reported as spoken yet. */
export interface PendingLine {
  id: string;
  text: string;
  /** Asked for while the call was idle: pointless once the person is back. */
  whileIdle: boolean;
}

/** The last failover the browser asked for, to recognise the same request again. */
export interface FailoverRequest {
  attempt: number;
  fromProvider: string;
  reason: string;
  target: string | null;
}

/**
 * Everything the server knows about one call. It is plain data, so a store can keep it as is.
 * A custom store has to save every field, also those added by later versions.
 */
export interface Session {
  id: string;
  persona: Persona;
  provider: ProviderName;
  metadata: Record<string, unknown>;
  status: 'starting' | 'active' | 'ended';
  attempts: Attempt[];
  history: TranscriptTurn[];
  createdAt: Date;
  lastHeartbeatAt: Date;
  /** Grants already given for a failover, by the provider it left. */
  grants: Partial<Record<string, AttemptGrant>>;
  /** End of the whole call, fixed at the start and unchanged by a failover. */
  deadlineAt: Date | null;
  /** True while a provider call may still be running. */
  needsCleanup: boolean;
  /** SHA-256 of the browser's token. The token itself is never stored. */
  clientTokenHash: string | null;
  inputMode: InputMode;
  /** Open push-to-talk commits, oldest first; each admits one brain call. */
  pttCommits: PendingCommit[];
  /** What the application wants the avatar to say next, oldest first. */
  lines: PendingLine[];
  /** When the present silence was reported as idle. */
  idleAt: Date | null;
  /** How long the call had been quiet at `idleAt`. */
  idleQuietSeconds: number;
  /** What `authorize` returned. Never sent to the browser. */
  auth: Record<string, unknown> | null;
  manualSwitches: number;
  failoverRequest: FailoverRequest | null;
  /** The last attempt the browser was given; it never hears of one that failed. */
  grantedAttempt: number;
  canRejoin: boolean;
  reconnectUntil: Date | null;
  networkBack: boolean;
  rejoins: number;
  liveSince: Date | null;
  liveReported: boolean;
  liveSeconds: number;
  endingSoonReported: boolean;
  endReason: string | null;
}

export function newSession(
  fields: Pick<Session, 'id' | 'persona' | 'provider'> & Partial<Session>,
): Session {
  const now = new Date();
  return {
    metadata: {},
    status: 'active',
    attempts: [],
    history: [],
    createdAt: now,
    lastHeartbeatAt: now,
    grants: {},
    deadlineAt: null,
    needsCleanup: false,
    clientTokenHash: null,
    inputMode: 'hands_free',
    pttCommits: [],
    lines: [],
    idleAt: null,
    idleQuietSeconds: 0,
    auth: null,
    manualSwitches: 0,
    failoverRequest: null,
    grantedAttempt: 0,
    canRejoin: false,
    reconnectUntil: null,
    networkBack: false,
    rejoins: 0,
    liveSince: null,
    liveReported: false,
    liveSeconds: 0,
    endingSoonReported: false,
    endReason: null,
    ...fields,
  };
}

/** The newest attempt of a session. */
export function currentAttempt(session: Session): Attempt | null {
  return session.attempts.at(-1) ?? null;
}

/** Key of the newest attempt, for its provider marker. */
export function attemptKey(session: Session): string | null {
  return currentAttempt(session)?.key ?? null;
}

/** A call that may still cost money. Holds no token, key, prompt, metadata or transcript. */
export interface RunningSession {
  readonly sessionId: string;
  /** `userId` given to `createSession`, or `user_id` returned by `authorize`. */
  readonly userId: string | null;
  /** Persona name. */
  readonly persona: string;
  readonly provider: ProviderName;
  /** `ended` calls are listed only while a provider stop is unconfirmed. */
  readonly status: Session['status'];
  readonly startedAt: Date;
  /** When the server ends the call at the latest; `null` until pre-flight has passed. */
  readonly deadlineAt: Date | null;
  /** True while the server is still trying to stop a provider. */
  readonly stopPending: boolean;
}

/** Browser-safe provider credentials. */
export type Credentials =
  | { type: 'anam'; session_token: string }
  | { type: 'tavus'; conversation_id: string; room_url: string; meeting_token: string };

/** Settings for the browser package. */
export interface ClientConfig {
  startTimeoutMs: number;
  mediaStallMs: number;
  inputMode: InputMode;
  cameraToProvider: boolean;
  camera: CameraMode;
  brainMode: BrainMode;
  /** Push-to-talk tuning per provider. */
  ptt: Record<string, unknown>;
  /** True only when this attempt speaks the greeting. */
  greeting: boolean;
}

/** What the browser needs for one provider attempt, without its token. */
export interface AttemptGrant {
  sessionId: string;
  persona: string;
  provider: ProviderName;
  attempt: number;
  remaining: ProviderName[];
  credentials: Credentials;
  clientConfig: ClientConfig;
  maxSessionSeconds: number;
  deadlineAt: Date;
}

/**
 * The answer for the browser that started a call. Return it as JSON, for example with
 * `Response.json(grant)` or `res.json(grant)`: `toJSON()` writes it as the browser package reads it.
 */
export class SessionGrant {
  readonly sessionId: string;
  readonly persona: string;
  readonly provider: ProviderName;
  readonly attempt: number;
  /** Providers that are left for a failover. */
  readonly remaining: readonly ProviderName[];
  readonly credentials: Credentials;
  readonly clientConfig: Readonly<ClientConfig>;
  readonly maxSessionSeconds: number;
  readonly deadlineAt: Date;
  /** Secret of this one call. Every later request of its browser carries it. */
  readonly clientToken: string;

  constructor(grant: AttemptGrant, clientToken: string) {
    this.sessionId = grant.sessionId;
    this.persona = grant.persona;
    this.provider = grant.provider;
    this.attempt = grant.attempt;
    this.remaining = grant.remaining;
    this.credentials = grant.credentials;
    this.clientConfig = grant.clientConfig;
    this.maxSessionSeconds = grant.maxSessionSeconds;
    this.deadlineAt = grant.deadlineAt;
    this.clientToken = clientToken;
  }

  /** The grant in the wire format of `contracts/session-grant.json`. */
  toJSON(): Record<string, unknown> {
    const config = this.clientConfig;
    return {
      session_id: this.sessionId,
      persona: this.persona,
      provider: this.provider,
      attempt: this.attempt,
      remaining: this.remaining,
      credentials: this.credentials,
      client_config: {
        start_timeout_ms: config.startTimeoutMs,
        media_stall_ms: config.mediaStallMs,
        input_mode: config.inputMode,
        camera_to_provider: config.cameraToProvider,
        camera: config.camera,
        brain_mode: config.brainMode,
        ptt: config.ptt,
        greeting: config.greeting,
      },
      max_session_seconds: this.maxSessionSeconds,
      deadline_at: this.deadlineAt.toISOString(),
      client_token: this.clientToken,
    };
  }

  /** Keeps the token and the credentials out of `console.log`. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `SessionGrant { sessionId: '${this.sessionId}', provider: '${this.provider}', attempt: ${this.attempt} }`;
  }
}

/** One message for an LLM. */
export interface Message {
  role: 'user' | 'assistant';
  content: string;
}

interface BrainContextFields {
  persona: Persona;
  sessionId: string;
  messages: Message[];
  metadata: Record<string, unknown>;
  provider: ProviderName;
  signal?: AbortSignal;
  generationId?: string;
  attempt?: number;
  firstTokenDeadline?: number | null;
  auth?: Readonly<Record<string, unknown>> | null;
  perception?: readonly PerceptionItem[] | null;
  brainOrder?: readonly string[] | null;
  brainExhaustedLine?: string | null;
}

/** What your brain function gets for one reply. */
export class BrainContext {
  /** The persona of the call. With a `language`, `prompt` ends with the instruction to speak it. */
  readonly persona: Persona;
  readonly sessionId: string;
  /** The conversation so far; the last message is the one to answer. */
  readonly messages: Message[];
  /** Untrusted values from the browser, overwritten by the persona's own metadata. */
  readonly metadata: Record<string, unknown>;
  readonly provider: ProviderName;
  /**
   * Aborts when the reply is no longer wanted: the user interrupted, the call ended or a timeout
   * passed. Give it to your LLM client, so it stops generating.
   */
  readonly signal: AbortSignal;
  /** One id per reply, shared by repeated requests for it. */
  readonly generationId: string;
  /** Number of the provider attempt that asks. */
  readonly attempt: number;
  /** Time limit for the first text, on the `performance.now()` clock in milliseconds. */
  firstTokenDeadline: number | null;
  /** What `authorize` returned, read-only. */
  readonly auth: Readonly<Record<string, unknown>> | null;
  /** What Tavus saw and heard in this turn, with `perceptionToBrain`. */
  readonly perception: readonly PerceptionItem[] | null;
  /** The persona's own order of built-in LLMs. */
  readonly brainOrder: readonly string[] | null;
  /** The persona's own words for when every LLM failed. */
  readonly brainExhaustedLine: string | null;

  constructor(fields: BrainContextFields) {
    this.persona = fields.persona;
    this.sessionId = fields.sessionId;
    this.messages = fields.messages;
    this.metadata = fields.metadata;
    this.provider = fields.provider;
    this.signal = fields.signal ?? new AbortController().signal;
    this.generationId = fields.generationId ?? '';
    this.attempt = fields.attempt ?? 0;
    this.firstTokenDeadline = fields.firstTokenDeadline ?? null;
    this.auth = fields.auth ?? null;
    this.perception = fields.perception ?? null;
    this.brainOrder = fields.brainOrder ?? null;
    this.brainExhaustedLine = fields.brainExhaustedLine ?? null;
  }

  /** True once the reply is no longer wanted. */
  get cancelled(): boolean {
    return this.signal.aborted;
  }

  /** Seconds left for the first text, or `null` without a limit. */
  remainingFirstTokenSeconds(): number | null {
    if (this.firstTokenDeadline === null) return null;
    return Math.max(0, (this.firstTokenDeadline - monotonic()) / 1000);
  }

  /** The same context with some fields replaced. */
  with(fields: Partial<BrainContextFields>): BrainContext {
    return new BrainContext(Object.assign({}, this, fields));
  }
}

/** Writes one reply, piece by piece. */
export type BrainFunction = (ctx: BrainContext) => AsyncIterable<string>;

/** What happened in a call. */
export type SessionEventName =
  | 'started'
  | 'live'
  | 'failover'
  | 'network_lost'
  | 'network_back'
  | 'idle'
  | 'active'
  | 'ending_soon'
  | 'ended'
  | 'error'
  | 'orphan_ended';

/** An event for `onSessionEvent`, with details where they apply. */
export interface SessionEvent {
  readonly name: SessionEventName;
  /**
   * `ended`: why, for example `idle_timeout`, `deadline` or `heartbeat_lost`. `failover`: what the
   * browser reported, `network` for a rejoin.
   */
  readonly reason: string | null;
  /** `idle`, `network_lost` and `ending_soon`: time left, `null` when the call goes on. */
  readonly endsInSeconds: number | null;
  /** `live` and `failover`: the provider now on the call. */
  readonly provider: ProviderName | null;
  /** `failover`: the provider before. */
  readonly fromProvider: ProviderName | null;
  /** `ended`: how long the avatar was on screen. */
  readonly seconds: number | null;
  /** `ended`: every provider that was used, in order. */
  readonly providers: readonly ProviderName[] | null;
}

export function sessionEvent(
  name: SessionEventName,
  details: Partial<Omit<SessionEvent, 'name'>> = {},
): SessionEvent {
  return {
    name,
    reason: null,
    endsInSeconds: null,
    provider: null,
    fromProvider: null,
    seconds: null,
    providers: null,
    ...details,
  };
}
