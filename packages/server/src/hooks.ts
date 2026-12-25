/**
 * Calls to the application's own callbacks, `onSessionEvent` and `onTranscript`.
 *
 * They may throw or never finish. Each call runs in the background with a time limit, so it can
 * never lose a grant or delay the stop of a paid call. Failures are logged, never thrown.
 *
 * Calls for one session run one at a time, in order, so an application sees a conversation in
 * order and hears last that it ended. Sessions never wait for each other.
 */
import { errorClass, settledWithin, TimeoutError, withTimeout } from './async';
import { logEvent, type Logger } from './logging';

/** Longest time one callback may run before the next one starts. */
export const HOOK_TIMEOUT_MS = 10_000;

interface HookCall {
  /** Name of the callback, for the logs. */
  hook: string;
  sessionId: string | null;
  call: () => Promise<void> | void;
  failureEvent?: string;
}

export class HookDispatcher {
  private readonly open = new Set<Promise<void>>();
  /** Newest call of each session, which the session's next call waits for. */
  private readonly last = new Map<string, Promise<void>>();
  private closed = false;

  constructor(
    private readonly logger: Logger,
    private readonly timeoutMs = HOOK_TIMEOUT_MS,
  ) {}

  /** Start a call in the background; returns at once. */
  dispatch(hook: HookCall): void {
    const { sessionId } = hook;
    const previous = sessionId === null ? undefined : this.last.get(sessionId);
    const running = this.run(hook, previous).finally(() => {
      this.open.delete(running);
      if (sessionId !== null && this.last.get(sessionId) === running) this.last.delete(sessionId);
    });
    this.open.add(running);
    if (sessionId !== null) this.last.set(sessionId, running);
  }

  private async run(hook: HookCall, previous: Promise<void> | undefined): Promise<void> {
    await previous;
    if (this.closed) return;
    const fields = { session_id: hook.sessionId, hook: hook.hook };
    try {
      // A call that does not finish in time is left behind, never waited for.
      await withTimeout(
        Promise.resolve().then(() => hook.call()),
        this.timeoutMs,
      );
    } catch (error) {
      if (error instanceof TimeoutError) logEvent(this.logger, 'warn', 'hook.timeout', fields);
      else
        logEvent(this.logger, 'error', hook.failureEvent ?? 'hook.failed', {
          ...fields,
          error_class: errorClass(error),
        });
    }
  }

  /** Wait until every call, including ones added meanwhile, has finished. */
  async idle(): Promise<void> {
    while (this.open.size > 0) await Promise.all(this.open);
  }

  /** Wait up to `ms` for the open calls, then give up on the rest. */
  async close(ms: number): Promise<void> {
    if (!(await settledWithin(this.idle(), ms)))
      logEvent(this.logger, 'warn', 'hook.abandoned', { count: this.open.size });
    this.closed = true;
  }
}
