import { createLogger } from './logger';
import type { Logger } from './logger';

/**
 * A small typed event emitter with explicit listener cleanup. A listener that throws never
 * breaks the emitter's caller (e.g. teardown, the server `/end` call) or the other
 * listeners: the exception is logged and the remaining listeners still run.
 */
export class Emitter<T extends object> {
  private listeners = new Map<keyof T, Set<(value: never) => void>>();
  constructor(private readonly logger: Logger = createLogger()) {}
  on<K extends keyof T>(event: K, callback: (value: T[K]) => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(callback);
    this.listeners.set(event, set);
    return () => {
      set.delete(callback);
    };
  }
  emit<K extends keyof T>(event: K, value: T[K]): void {
    for (const callback of [...(this.listeners.get(event) ?? [])]) {
      try {
        callback(value as never);
      } catch (cause) {
        this.logger.error('listener.failed', {
          event: String(event),
          error_class: cause instanceof Error ? cause.name : typeof cause,
        });
      }
    }
  }
  clear(): void {
    this.listeners.clear();
  }
  /** Number of active callbacks, for lifecycle diagnostics. */
  count(): number {
    return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
  }
}
