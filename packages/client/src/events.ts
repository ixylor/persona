/** A small typed event emitter with explicit listener cleanup. */
export class Emitter<T extends object> {
  private listeners = new Map<keyof T, Set<(value: never) => void>>();
  on<K extends keyof T>(event: K, callback: (value: T[K]) => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(callback);
    this.listeners.set(event, set);
    return () => {
      set.delete(callback);
    };
  }
  emit<K extends keyof T>(event: K, value: T[K]): void {
    for (const callback of this.listeners.get(event) ?? []) callback(value as never);
  }
  clear(): void {
    this.listeners.clear();
  }
  /** Number of active callbacks, for lifecycle diagnostics. */
  count(): number {
    return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
  }
}
