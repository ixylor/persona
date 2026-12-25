/** What every part of the call handling shares. */
import { errorClass, ignore } from '../async';
import type { CallState } from '../call-state';
import { HttpError } from '../errors';
import type { EventHook, TranscriptHook } from '../generation';
import type { HookDispatcher } from '../hooks';
import { HttpStatusError } from '../http';
import { logEvent, type LogFields, type Logger, type LogLevel } from '../logging';
import {
  secondsBetween,
  type Attempt,
  type Clock,
  type Session,
  type SessionEvent,
} from '../models';
import type { ProviderName } from '../persona';
import type { ProviderAdapter } from '../providers/base';
import type { SessionStore } from '../store';

/** Times and limits that tests shorten. */
export interface Timings {
  /** Waits between the tries of one stop. The last one only counts as a try. */
  stopRetryMs: readonly number[];
  /** Total time one cleanup spends on the stops of one session. */
  cleanupDeadlineMs: number;
  /** Sessions cleaned up at the same time. */
  cleanupConcurrency: number;
  /** Longest time a failover waits for the old provider; the sweeper goes on after it. */
  failoverStopMs: number;
  /** Total time a shutdown spends ending calls. */
  shutdownMs: number;
  /** Longest time a shutdown waits for the application's callbacks. */
  hooksDrainMs: number;
  /** Waits between the checks of a call the browser reported but Anam does not show yet. */
  claimDelaysMs: readonly number[];
  listingTimeoutMs: number;
  /** Longest a start waits for the translated greeting. */
  translationMs: number;
  initialSweepMs: number;
  /** Time between two passes of the watchdog and the sweeper. */
  sweepIntervalMs: number;
}

export const DEFAULT_TIMINGS: Timings = {
  stopRetryMs: [500, 1000, 2000],
  cleanupDeadlineMs: 20_000,
  cleanupConcurrency: 8,
  failoverStopMs: 5000,
  shutdownMs: 10_000,
  hooksDrainMs: 5000,
  claimDelaysMs: [2000, 2000, 3000, 5000, 8000, 15_000],
  listingTimeoutMs: 20_000,
  translationMs: 4000,
  initialSweepMs: 30_000,
  sweepIntervalMs: 10_000,
};

export interface Limits {
  maxConcurrentSessions: number;
  maxSwitchesPerSession: number;
  maxSessionsPerUser: number | null;
  heartbeatTimeoutSeconds: number;
  reconnectSeconds: number;
}

interface CoreFields {
  store: SessionStore;
  clock: Clock;
  logger: Logger;
  hooks: HookDispatcher;
  adapters: ReadonlyMap<ProviderName, ProviderAdapter>;
  state: CallState;
  limits: Limits;
  onEvent: EventHook | null;
  onTranscript: TranscriptHook | null;
}

interface LogDetails extends LogFields {
  provider?: ProviderName;
  /** The attempt the entry is about, when it is not the newest one. */
  stopping?: Attempt;
}

export class CallCore {
  readonly store: SessionStore;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly hooks: HookDispatcher;
  readonly adapters: ReadonlyMap<ProviderName, ProviderAdapter>;
  readonly state: CallState;
  readonly limits: Limits;
  readonly onTranscript: TranscriptHook | null;
  readonly timings: Timings = { ...DEFAULT_TIMINGS };
  /** Aborts when the server stops. */
  readonly closing = new AbortController();
  readonly onEvent: EventHook | null;
  private readonly open = new Set<Promise<unknown>>();

  constructor(fields: CoreFields) {
    this.store = fields.store;
    this.clock = fields.clock;
    this.logger = fields.logger;
    this.hooks = fields.hooks;
    this.adapters = fields.adapters;
    this.state = fields.state;
    this.limits = fields.limits;
    this.onEvent = fields.onEvent;
    this.onTranscript = fields.onTranscript;
  }

  adapter(name: ProviderName): ProviderAdapter {
    const adapter = this.adapters.get(name);
    if (!adapter) throw new Error(`No adapter for provider '${name}'`);
    return adapter;
  }

  /** Run work while holding the lock of a session. */
  readonly hold = <T>(sessionId: string, work: () => Promise<T>): Promise<T> =>
    this.state.locks.hold(sessionId, work);

  /** Send an event to the application, in the background. */
  notify(sessionId: string | null, event: SessionEvent): void {
    const { onEvent } = this;
    if (onEvent)
      this.hooks.dispatch({
        hook: 'on_session_event',
        sessionId,
        call: () => onEvent(sessionId, event),
      });
  }

  /** Let work go on after its request was answered. It must handle its own failures. */
  background(work: Promise<unknown>): void {
    ignore(work);
    const watched = work.finally(() => this.open.delete(watched));
    ignore(watched);
    this.open.add(watched);
  }

  /** The work started with {@link background} that has not finished. */
  get openWork(): Promise<unknown> {
    return Promise.allSettled(this.open);
  }

  /** Whole seconds until the call's time limit. */
  secondsLeft(session: Session): number {
    if (session.deadlineAt === null) return session.persona.maxSessionSeconds;
    return Math.trunc(secondsBetween(this.clock(), session.deadlineAt));
  }

  log(level: LogLevel, event: string, session: Session, details: LogDetails = {}): void {
    const { stopping, provider, ...fields } = details;
    logEvent(this.logger, level, event, {
      session_id: session.id,
      provider: stopping?.provider ?? provider ?? session.provider,
      attempt: stopping ? session.attempts.indexOf(stopping) + 1 : session.attempts.length,
      ...fields,
    });
  }

  logFailure(event: string, error: unknown, fields: LogFields = {}): void {
    logEvent(this.logger, 'error', event, { error_class: errorClass(error), ...fields });
  }

  logStartFailure(session: Session, provider: ProviderName, error: unknown): void {
    this.log('warn', 'provider.start.failed', session, {
      provider,
      error_class: errorClass(error),
      status_code: error instanceof HttpStatusError ? error.status : null,
    });
  }

  /** The session of a request, unless its call is over. */
  async live(sessionId: string): Promise<Session> {
    const session = await this.store.get(sessionId);
    if (!session) throw new HttpError(404, { error: 'session_not_found' });
    // An end that could not be stored counts too: its provider is already being stopped.
    if (session.status === 'ended' || this.state.unreportedEnds.has(sessionId))
      throw callOver(session);
    return session;
  }
}

/** The answer to a browser whose call is over. */
export function callOver(session: Session): HttpError {
  const isIdle =
    session.endReason === 'idle_timeout' || session.attempts.at(-1)?.endReason === 'idle_timeout';
  return new HttpError(410, {
    error: 'session_ended',
    ...(isIdle ? { reason: 'idle_timeout' } : {}),
  });
}
