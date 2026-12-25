/** Where sessions are kept. */
import type { DatabaseSync } from 'node:sqlite';
import {
  secondsBetween,
  systemClock,
  type Clock,
  type Session,
  type TranscriptTurn,
} from './models';

/** Turns kept per session: this many from the brain, and as many from other sources. */
const MAX_TURNS = 500;
/** Tavus PAL ids kept for reuse. */
const MAX_PALS = 128;

/** Remembers the PALs made on demand, so a restart does not make them again. */
export interface TavusPalStore {
  loadTavusPals(): Promise<Record<string, string>>;
  /** Mark a PAL as used just now, and forget the oldest beyond 128. */
  saveTavusPal(digest: string, palId: string): Promise<void>;
}

/**
 * Storage for sessions. Implement it to keep them across restarts. It does not make several
 * servers work together: running answers, limits and push to talk stay in one process.
 */
export interface SessionStore extends Partial<TavusPalStore> {
  create(session: Session): Promise<void>;
  get(sessionId: string): Promise<Session | null>;
  /** Save a session, but keep the stored `history`: only `appendTurn` changes that. */
  update(session: Session): Promise<void>;
  appendTurn(sessionId: string, turn: TranscriptTurn): Promise<void>;
  /** Find the session one of whose attempts has this provider id. */
  findByProviderSession(providerSessionId: string): Promise<Session | null>;
  /** Sessions that may still cost money: not ended, or `needsCleanup`. */
  listActive(): Promise<Session[]>;
}

export function isPalStore(store: SessionStore): store is SessionStore & TavusPalStore {
  return typeof store.loadTavusPals === 'function' && typeof store.saveTavusPal === 'function';
}

/** The PAL cache could not be read or written. */
export class PalCacheError extends Error {
  override readonly name = 'PalCacheError';
}

export interface InMemoryStoreOptions {
  /** How long ended sessions are kept. Default: one day. */
  ttlSeconds?: number;
  /** SQLite file for the ids of on-demand Tavus PALs, so they survive a restart. */
  tavusPalCachePath?: string;
  clock?: Clock;
}

/** Keeps sessions in this process. Run exactly one process with it. */
export class InMemoryStore implements SessionStore, TavusPalStore {
  private readonly sessions = new Map<string, Session>();
  private readonly pals = new Map<string, string>();
  private readonly ttlSeconds: number;
  private readonly palCachePath: string | null;
  private readonly clock: Clock;

  constructor(options: InMemoryStoreOptions = {}) {
    this.ttlSeconds = options.ttlSeconds ?? 86_400;
    this.palCachePath = options.tavusPalCachePath ?? null;
    this.clock = options.clock ?? systemClock;
  }

  async create(session: Session): Promise<void> {
    this.sessions.set(session.id, session);
    return Promise.resolve();
  }

  async get(sessionId: string): Promise<Session | null> {
    this.forgetExpired();
    return Promise.resolve(this.sessions.get(sessionId) ?? null);
  }

  async update(session: Session): Promise<void> {
    const existing = this.sessions.get(session.id);
    // A caller with an older copy must not drop turns that were added since.
    if (existing && existing !== session) session.history = existing.history;
    this.sessions.set(session.id, session);
    return Promise.resolve();
  }

  async appendTurn(sessionId: string, turn: TranscriptTurn): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return Promise.reject(new Error('Unknown session'));
    const { history } = session;
    history.push(turn);
    const trusted = turn.source === 'brain';
    const isSameKind = (item: TranscriptTurn): boolean => (item.source === 'brain') === trusted;
    if (history.filter(isSameKind).length > MAX_TURNS)
      history.splice(history.findIndex(isSameKind), 1);
    return Promise.resolve();
  }

  async findByProviderSession(providerSessionId: string): Promise<Session | null> {
    this.forgetExpired();
    for (const session of this.sessions.values())
      if (session.attempts.some((attempt) => attempt.providerSessionId === providerSessionId))
        return Promise.resolve(session);
    return Promise.resolve(null);
  }

  async listActive(): Promise<Session[]> {
    this.forgetExpired();
    return Promise.resolve(
      [...this.sessions.values()].filter(
        (session) => session.status !== 'ended' || session.needsCleanup,
      ),
    );
  }

  async loadTavusPals(): Promise<Record<string, string>> {
    if (this.palCachePath === null) return Object.fromEntries(this.pals);
    return Promise.resolve(
      this.withPalCache((db) =>
        Object.fromEntries(
          db
            .prepare('SELECT digest, id FROM tavus_pals')
            .all()
            .map((row) => [String(row.digest), String(row.id)]),
        ),
      ),
    );
  }

  async saveTavusPal(digest: string, palId: string): Promise<void> {
    if (this.palCachePath === null) {
      this.pals.delete(digest);
      this.pals.set(digest, palId);
      dropOldest(this.pals, MAX_PALS);
      return Promise.resolve();
    }
    this.withPalCache((db) => {
      // Replacing a row gives it a new rowid, so rowids are in order of use.
      db.prepare('INSERT OR REPLACE INTO tavus_pals VALUES (?, ?)').run(digest, palId);
      db.prepare(
        'DELETE FROM tavus_pals WHERE rowid IN (' +
          'SELECT rowid FROM tavus_pals ORDER BY rowid DESC LIMIT -1 OFFSET ?)',
      ).run(MAX_PALS);
    });
    return Promise.resolve();
  }

  private withPalCache<T>(work: (db: DatabaseSync) => T): T {
    let db: DatabaseSync | null = null;
    try {
      // Loaded on use: it prints a warning in Node 22, and most applications do not need it.
      const sqlite = process.getBuiltinModule('node:sqlite');
      db = new sqlite.DatabaseSync(this.palCachePath ?? '', { timeout: 5000 });
      db.exec('CREATE TABLE IF NOT EXISTS tavus_pals (digest TEXT PRIMARY KEY, id TEXT)');
      return work(db);
    } catch (error) {
      throw new PalCacheError('The Tavus PAL cache could not be used', { cause: error });
    } finally {
      db?.close();
    }
  }

  private forgetExpired(): void {
    const now = this.clock();
    for (const [id, session] of this.sessions)
      if (
        session.status === 'ended' &&
        !session.needsCleanup &&
        secondsBetween(session.createdAt, now) > this.ttlSeconds
      )
        this.sessions.delete(id);
  }
}

/** Remove the oldest entries of a map until it has at most `limit`. */
export function dropOldest(map: Map<unknown, unknown> | Set<unknown>, limit: number): void {
  for (const key of map.keys()) {
    if (map.size <= limit) return;
    map.delete(key);
  }
}
