/** Small building blocks for timeouts, locks and bounded concurrency. */

/** Longest delay a Node timer can hold; anything longer waits without a timer. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Something took longer than its limit. */
export class TimeoutError extends Error {
  override readonly name = 'TimeoutError';
  constructor(message = 'The operation timed out') {
    super(message);
  }
}

/** The work was given up because its caller went away. */
export class CancelledError extends Error {
  override readonly name: string = 'CancelledError';
  constructor(message = 'The operation was cancelled') {
    super(message);
  }
}

/** Milliseconds on a clock that never jumps. */
export function monotonic(): number {
  return performance.now();
}

/** Resolve after `ms` milliseconds, or reject with {@link CancelledError} when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CancelledError());
      return;
    }
    const stop = (): void => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** True once a signal aborted. A call, so the compiler does not assume it stays false. */
export function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** Mark a promise as watched, so a failure nobody waits for does not end the process. */
export function ignore(work: Promise<unknown>): void {
  work.catch(() => undefined);
}

/**
 * Wait for `work`, at most `ms` milliseconds, then reject with {@link TimeoutError}.
 * The work itself goes on: a promise cannot be stopped from outside.
 */
export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  if (ms > MAX_TIMER_MS) return work;
  ignore(work);
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        reject(new TimeoutError());
      },
      Math.max(0, ms),
    );
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** {@link withTimeout} until a point on the {@link monotonic} clock. */
export function withDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
  return withTimeout(work, deadline - monotonic());
}

/** Wait until `work` settles or `ms` milliseconds passed; true when it settled. */
export async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  try {
    await withTimeout(
      work.then(
        () => undefined,
        () => undefined,
      ),
      ms,
    );
    return true;
  } catch {
    return false;
  }
}

/** Wait for `work`, but reject with {@link CancelledError} as soon as `signal` aborts. */
export async function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  ignore(work);
  if (signal.aborted) throw new CancelledError();
  let stop: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => {
      reject(new CancelledError());
    };
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (stop) signal.removeEventListener('abort', stop);
  }
}

/** Runs one piece of work at a time, in the order it was asked for. */
export class Mutex {
  private last: Promise<unknown> = Promise.resolve();

  /** Run `work` once everything asked for earlier has finished. */
  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.last.then(work);
    this.last = result.catch(() => undefined);
    return result;
  }
}

/** One lock per session, kept only while somebody holds it or waits for it. */
export class SessionLocks {
  private readonly entries = new Map<string, { mutex: Mutex; users: number }>();

  /** Number of sessions whose lock is in use. */
  get size(): number {
    return this.entries.size;
  }

  /** Run `work` while holding the lock of `id`. */
  async hold<T>(id: string, work: () => Promise<T>): Promise<T> {
    const entry = this.entries.get(id) ?? { mutex: new Mutex(), users: 0 };
    this.entries.set(id, entry);
    entry.users += 1;
    try {
      return await entry.mutex.run(work);
    } finally {
      entry.users -= 1;
      if (entry.users === 0) this.entries.delete(id);
    }
  }
}

/** Run everything to its end, then throw the first failure: nothing goes on unattended. */
export async function together(work: Iterable<Promise<unknown>>): Promise<void> {
  for (const result of await Promise.allSettled(work))
    if (result.status === 'rejected') throw result.reason;
}

/** Run `work` for every item, at most `limit` at once. `work` must handle its own failures. */
export async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  const queue = items.values();
  const worker = async (): Promise<void> => {
    for (const item of queue) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Name of an error for the logs. Never its message, which may hold request data. */
export function errorClass(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  return error.name === 'Error' ? error.constructor.name : error.name;
}
