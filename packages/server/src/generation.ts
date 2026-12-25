/** One reply being written, shared by every provider request for the same user turn. */
import { randomUUID } from 'node:crypto';
import {
  abortable,
  CancelledError,
  errorClass,
  monotonic,
  Mutex,
  settledWithin,
  TimeoutError,
  withDeadline,
  withTimeout,
} from './async';
import { callBrain, closeIterator } from './brains/fallback';
import type { Brain } from './brains/types';
import type { HookDispatcher } from './hooks';
import { logEvent, type LogFields, type Logger, type LogLevel } from './logging';
import {
  attemptKey as newestAttemptKey,
  BrainContext,
  currentAttempt,
  sessionEvent,
  transcriptTurn,
  type Session,
  type SessionEvent,
  type TranscriptTurn,
} from './models';
import type { ProviderName } from './persona';
import type { SessionStore } from './store';

/** Receives each finished turn of a call. */
export type TranscriptHook = (sessionId: string, turn: TranscriptTurn) => Promise<void> | void;
/** Receives the events of a call. The id is `null` for a provider call no session knows. */
export type EventHook = (sessionId: string | null, event: SessionEvent) => Promise<void> | void;

/** Longest time for saving a reply after it ended. */
export const FINALIZE_TIMEOUT_MS = 5000;

/** What replies need from the server. */
export interface GenerationServices {
  brain: Brain;
  store: SessionStore;
  hooks: HookDispatcher;
  logger: Logger;
  onTranscript: TranscriptHook | null;
  onEvent: EventHook | null;
  /** Limit for the first text. */
  firstTokenTimeoutMs: number | null;
  /** Limit between two pieces of text. */
  idleTimeoutMs: number | null;
}

interface GenerationFields {
  context: Omit<
    ConstructorParameters<typeof BrainContext>[0],
    'signal' | 'generationId' | 'attempt' | 'firstTokenDeadline'
  >;
  userText: string;
  attempt: number;
  attemptKey: string | null;
  /** When the request came, on the clock of {@link BrainRuns}. */
  created: number;
}

/** Send a stored turn to `onTranscript`, after the earlier callbacks of the session. */
export function dispatchTranscript(
  hooks: HookDispatcher,
  hook: TranscriptHook | null,
  sessionId: string,
  turn: TranscriptTurn,
): void {
  if (hook)
    hooks.dispatch({
      hook: 'on_transcript',
      sessionId,
      failureEvent: 'brain.hook.failed',
      call: () => hook(sessionId, turn),
    });
}

/**
 * The provider of the live attempt a marker names, else `null`: only the newest attempt may ask,
 * and only while nobody wants it stopped. Before any attempt exists the marker names none.
 */
export function admittedProvider(session: Session, key: string | null): ProviderName | null {
  const attempt = currentAttempt(session);
  if (!attempt) return key === null ? session.provider : null;
  return key !== null && key === newestAttemptKey(session) && attempt.stopState === 'none'
    ? attempt.provider
    : null;
}

/** Wakes everybody who waits for the next change. */
class Pulse {
  private wake: () => void = () => undefined;
  /** Resolves at the next {@link fire}. Take it before checking the state. */
  next: Promise<void> = this.arm();

  private arm(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve;
    });
  }

  fire(): void {
    const { wake } = this;
    this.next = this.arm();
    wake();
  }
}

export class Generation {
  readonly context: BrainContext;
  readonly sessionId: string;
  readonly provider: ProviderName;
  readonly attempt: number;
  readonly userText: string;
  readonly created: number;
  readonly chunks: string[] = [];
  /** True when a push-to-talk commit admitted this turn. */
  committed = false;
  /** The browser's id of that turn. */
  turnId: string | null = null;
  /** True once the user pressed to talk again: later requests are new speech. */
  beforeHold = false;
  done = false;
  failed = false;
  interrupted = false;
  /** True once this reply was cut off. */
  cancelled = false;
  /** True when it was complete already as somebody wanted to cut it off. */
  retired = false;
  /** Requests that stream this reply now. */
  subscribers = 0;
  finishedAt: number | null = null;
  firstTokenMs: number | null = null;
  /** True once the reply is stored, or given up: nothing later counts. */
  answerClosed = false;
  private task: Promise<void> | null = null;
  /** True once the brain has finished: only saving is left. */
  private written = false;
  private demanded = false;
  /** Which time limit the brain missed. */
  private timeoutReason: 'first_token' | 'idle' | null = null;
  private readonly attemptKey: string | null;
  private readonly startedAt = monotonic();
  private readonly stop = new AbortController();
  private readonly change = new Pulse();
  private readonly demand = new Pulse();
  private readonly saving = new Mutex();

  constructor(
    private readonly services: GenerationServices,
    fields: GenerationFields,
  ) {
    this.context = new BrainContext({
      ...fields.context,
      signal: this.stop.signal,
      generationId: randomUUID().replaceAll('-', ''),
      attempt: fields.attempt,
    });
    this.sessionId = this.context.sessionId;
    this.provider = this.context.provider;
    this.attempt = fields.attempt;
    this.attemptKey = fields.attemptKey;
    this.userText = fields.userText;
    this.created = fields.created;
  }

  /** Resolves at the next new piece of text or at the end. */
  get changed(): Promise<void> {
    return this.change.next;
  }

  get started(): boolean {
    return this.task !== null;
  }

  /** True while the brain works on this reply. */
  get running(): boolean {
    return this.task !== null && !this.done;
  }

  /** True when the whole reply is there, also while it is still being saved. */
  get complete(): boolean {
    return this.written && !this.interrupted && !this.failed;
  }

  /** Ask for the next piece: the brain is only read as fast as somebody listens. */
  requestMore(): void {
    this.demanded = true;
    this.demand.fire();
  }

  /** Start the brain once. `onDone` runs when it has finished and the reply is saved. */
  ensureStarted(onDone: (generation: Generation) => void): void {
    if (this.task === null && !this.done) this.task = this.run(onDone);
  }

  /** Cut the reply off. What was said so far is still saved. */
  cancel(): void {
    if (this.done || this.cancelled) return;
    if (this.written) {
      // Nothing left to cut off: let it be saved, but give it to no later request.
      this.beforeHold = true;
      this.retired = true;
      return;
    }
    this.cancelled = true;
    this.stop.abort();
    if (this.task === null) {
      this.interrupted = true;
      this.done = true;
      this.change.fire();
    }
  }

  /** Wait at most `ms` for the end; true when it came. */
  async waitFinished(ms: number): Promise<boolean> {
    return this.task === null || this.done || (await settledWithin(this.task, ms));
  }

  private async run(onDone: (generation: Generation) => void): Promise<void> {
    let iterator: AsyncIterator<unknown> | null = null;
    try {
      try {
        if (!(await abortable(this.canStart(), this.stop.signal))) {
          this.interrupted = true;
          return;
        }
        const { firstTokenTimeoutMs, idleTimeoutMs } = this.services;
        let deadline = firstTokenTimeoutMs === null ? null : this.startedAt + firstTokenTimeoutMs;
        this.context.firstTokenDeadline = deadline;
        iterator = callBrain(this.services.brain, this.context)[Symbol.asyncIterator]();
        for (;;) {
          // Waiting for a listener is not the brain's fault: its time runs only while it is asked.
          await this.demandedByListener();
          if (this.firstTokenMs !== null)
            deadline = idleTimeoutMs === null ? null : monotonic() + idleTimeoutMs;
          let next: IteratorResult<unknown>;
          try {
            next = await abortable(
              withDeadline(iterator.next(), deadline ?? Infinity),
              this.stop.signal,
            );
          } catch (error) {
            if (error instanceof TimeoutError && deadline !== null && monotonic() >= deadline - 1)
              this.timeoutReason = this.firstTokenMs === null ? 'first_token' : 'idle';
            throw error;
          }
          if (next.done) {
            this.written = true;
            break;
          }
          if (typeof next.value !== 'string')
            throw new TypeError('brain yielded a non-string chunk');
          if (next.value) this.firstTokenMs ??= monotonic() - this.startedAt;
          this.chunks.push(next.value);
          this.change.fire();
        }
      } catch (error) {
        if (this.cancelled && error instanceof CancelledError) this.interrupted = true;
        else {
          this.failed = true;
          this.log('error', 'brain.error', {
            generation_id: this.context.generationId,
            ...(this.timeoutReason ? { reason: this.timeoutReason } : {}),
            error_class: errorClass(error),
          });
          this.stop.abort(); // so a brain that is only slow stops as well
        }
      }
      try {
        await withTimeout(this.finalize(iterator), FINALIZE_TIMEOUT_MS);
      } catch (error) {
        this.log('error', 'brain.finalize.failed', { error_class: errorClass(error) });
      }
    } finally {
      this.done = true;
      onDone(this);
      this.change.fire();
    }
  }

  private async demandedByListener(): Promise<void> {
    while (!this.demanded) await abortable(this.demand.next, this.stop.signal);
    this.demanded = false;
  }

  /** Save what was said until now, for a reply whose end cannot be waited for. */
  async closeAnswer(): Promise<void> {
    try {
      await withTimeout(this.save(!this.complete), FINALIZE_TIMEOUT_MS);
    } catch (error) {
      this.log('error', 'brain.finalize.failed', { error_class: errorClass(error) });
    }
    this.change.fire();
  }

  private save(interrupted: boolean): Promise<boolean> {
    return this.saving.run(async () => {
      if (this.answerClosed) return false;
      this.answerClosed = true;
      const text = this.chunks.join('');
      if (!text) return true;
      const { provider, sessionId } = this; // a cut-off reply keeps the provider that asked for it
      const turn = transcriptTurn({
        role: 'assistant',
        text,
        provider,
        source: 'brain',
        interrupted,
      });
      await this.services.store.appendTurn(sessionId, turn);
      const { hooks, onTranscript } = this.services;
      if (!interrupted) dispatchTranscript(hooks, onTranscript, sessionId, turn);
      return true;
    });
  }

  private async finalize(iterator: AsyncIterator<unknown> | null): Promise<void> {
    if (this.interrupted) this.log('info', 'brain.turn.cancelled');
    if (iterator)
      closeIterator(iterator, (error) => {
        this.log('warn', 'brain.close.failed', { error_class: errorClass(error) });
      });
    const cutOff = this.interrupted || this.failed || (await this.isStale());
    if (!(await this.save(cutOff))) return;
    const { hooks, onEvent } = this.services;
    if (this.failed && onEvent)
      hooks.dispatch({
        hook: 'on_session_event',
        sessionId: this.sessionId,
        failureEvent: 'brain.hook.failed',
        call: () => onEvent(this.sessionId, sessionEvent('error')),
      });
    if (this.interrupted || this.failed) return;
    const timing = {
      generation_id: this.context.generationId,
      first_token_ms: this.firstTokenMs,
      total_ms: monotonic() - this.startedAt,
    };
    this.log('debug', 'brain.turn.completed', timing);
    this.log('info', 'brain.completed', timing);
  }

  private async isStale(): Promise<boolean> {
    const session = await this.services.store.get(this.sessionId);
    return (
      session === null || session.status === 'ended' || session.attempts.length !== this.attempt
    );
  }

  private async canStart(): Promise<boolean> {
    const session = await this.services.store.get(this.sessionId);
    return (
      session !== null &&
      session.status !== 'ended' &&
      session.attempts.length === this.attempt &&
      admittedProvider(session, this.attemptKey) === this.provider
    );
  }

  private log(level: LogLevel, event: string, fields: LogFields = {}): void {
    logEvent(this.services.logger, level, event, {
      session_id: this.sessionId,
      provider: this.provider,
      attempt: this.attempt,
      ...fields,
    });
  }
}
