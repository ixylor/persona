import type { ProviderName } from './providers';

/** A single replaceable caption or final transcript turn. */
export interface TranscriptEvent {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  final: boolean;
  interrupted: boolean;
  provider: ProviderName;
  seq?: number;
  /** Provider attempt number when received through a session. */
  attempt?: number;
}
interface StoredTurn {
  turn: TranscriptEvent;
  attempt: number;
  order: number;
}
/**
 * Stores provider transcripts, replacing partials. Turns are ordered by provider attempt
 * first, then by provider sequence within an attempt (unsequenced last), then by first
 * insertion, so a later provider's numbered turn never sorts before an earlier one.
 */
export class TranscriptStore {
  private turns = new Map<string, StoredTurn>();
  private inserted = 0;
  /** Reserve ordering before an asynchronous send, and insert only once it succeeds. */
  reserve(turn: TranscriptEvent, attempt: number): () => boolean {
    const order = this.inserted++;
    return () => this.upsert(turn, attempt, order);
  }
  /** Insert a turn or replace its latest partial; returns whether it changed. */
  upsert(turn: TranscriptEvent, attempt = 0, order?: number): boolean {
    const key = JSON.stringify([attempt, turn.provider, turn.id]);
    const stored = this.turns.get(key);
    const previous = stored?.turn;
    if (previous?.final && !turn.final) return false;
    if (previous && previous.seq !== undefined && turn.seq !== undefined && turn.seq < previous.seq)
      return false;
    if (
      previous &&
      previous.text === turn.text &&
      previous.final === turn.final &&
      previous.interrupted === turn.interrupted
    )
      return false;
    this.turns.set(key, {
      turn,
      attempt: stored?.attempt ?? attempt,
      order: stored?.order ?? order ?? this.inserted++,
    });
    return true;
  }
  /** Return turns ordered by attempt, provider sequence, then insertion. */
  all(): TranscriptEvent[] {
    return [...this.turns.values()]
      .sort(
        (a, b) =>
          a.attempt - b.attempt ||
          (a.turn.seq ?? Number.MAX_SAFE_INTEGER) - (b.turn.seq ?? Number.MAX_SAFE_INTEGER) ||
          a.order - b.order,
      )
      .map((stored) => stored.turn);
  }
}
