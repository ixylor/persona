/** The replies of every call: joins repeated requests and retires what the user talked over. */
import { monotonic } from './async';
import { FINALIZE_TIMEOUT_MS, type Generation } from './generation';
import { stripNoise } from './marker';

/** The same words again within this time are a provider's retry, not a new turn. */
export const RETRY_WINDOW_MS = 2000;
/** Longest wait for an older reply when the user speaks again in hands-free mode. */
const HANDS_FREE_CUTOFF_MS = 500;
/** How long a provider may ask again for a committed turn whose request it dropped. */
const DROPPED_TURN_MS = 30_000;
/** How long after a committed turn Anam may still send speech from before the release. */
const TRAILING_SPEECH_MS = 2500;
/** Replies nobody ever listened to are forgotten after this time. */
const UNSTARTED_TTL_MS = 30_000;
/** Committed turn ids kept per session, to recognise a late announcement. */
const MAX_COMMITS = 8;

/** Thai, Lao, Burmese, Khmer, Japanese and Chinese: written without spaces between words. */
const UNSPACED = /[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;

function words(text: string): string {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(' ');
}

/** True when `text` holds no words beyond a part of the committed turn. */
export function repeats(text: string, committed: string): boolean {
  const part = words(stripNoise(text));
  const whole = words(committed);
  if (!part || ` ${whole} `.includes(` ${part} `)) return true;
  return UNSPACED.test(part) && whole.includes(part);
}

/** What the browser told about its push-to-talk turns. */
interface TalkState {
  /** Newest announced hold; `null` for a browser that announces none. */
  newestHold: number | null;
  /** Newest committed turns, oldest first. */
  commits: string[];
  /** Turns committed before the newest hold: too late to be answered now. */
  overtaken: ReadonlySet<string>;
}

/** Everything about the replies of one process. */
export class BrainRuns {
  private readonly active = new Map<string, Generation[]>();
  /** The newest finished reply of each session. */
  private readonly recent = new Map<string, Generation>();
  /** Committed turns whose request the provider dropped. */
  private readonly droppedTurns = new Map<string, Generation>();
  private readonly talk = new Map<string, TalkState>();

  /** `now` gives monotonic milliseconds. */
  constructor(readonly now: () => number = monotonic) {}

  private running(sessionId: string): readonly Generation[] {
    return this.active.get(sessionId) ?? [];
  }

  private talkState(sessionId: string): TalkState {
    let state = this.talk.get(sessionId);
    if (!state) {
      state = { newestHold: null, commits: [], overtaken: new Set() };
      this.talk.set(sessionId, state);
    }
    return state;
  }

  private isRecent(generation: Generation): boolean {
    return generation.finishedAt !== null && this.now() - generation.finishedAt <= RETRY_WINDOW_MS;
  }

  /** The reply being written for exactly this user turn. */
  inFlight(sessionId: string, userText: string): Generation | null {
    return (
      this.running(sessionId).find(
        (run) => run.userText === userText && !run.done && !run.beforeHold && !run.cancelled,
      ) ?? null
    );
  }

  /** The reply finished just now for exactly this user turn. */
  replay(sessionId: string, userText: string): Generation | null {
    const recent = this.recent.get(sessionId);
    return recent?.userText === userText && this.isRecent(recent) ? recent : null;
  }

  /** True while the brain works on a reply for this session. */
  answering(sessionId: string): boolean {
    return this.running(sessionId).some((run) => run.running);
  }

  /** Remember a committed turn whose provider request went away before it was answered. */
  dropped(generation: Generation): void {
    if (generation.committed && !generation.beforeHold && !generation.cancelled)
      this.droppedTurns.set(generation.sessionId, generation);
  }

  /** The browser committed this turn: its hold is over. */
  turnCommitted(sessionId: string, turnId: string): void {
    const state = this.talkState(sessionId);
    state.commits = [...state.commits, turnId].slice(-MAX_COMMITS);
    // Committed again, for example after the hold that overtook it was cancelled: answer it.
    state.overtaken = new Set([...state.overtaken].filter((id) => id !== turnId));
  }

  /** The user began a new hold: no late request may get an earlier reply any more. */
  holdStarted(sessionId: string, turnId: string, seq: number | null = null): void {
    const state = this.talkState(sessionId);
    const newest = state.newestHold ?? -1;
    state.newestHold = Math.max(newest, seq ?? -1);
    // It was delayed on the way: this turn, or a newer one, is already answered.
    if (state.commits.includes(turnId) || (seq !== null && seq < newest)) return;
    state.overtaken = new Set(state.commits);
    this.droppedTurns.delete(sessionId);
    for (const run of this.running(sessionId)) run.beforeHold = true;
    const recent = this.recent.get(sessionId);
    if (recent) recent.beforeHold = true;
  }

  /** True when the user began to speak again before this turn's request arrived. */
  isOvertaken(sessionId: string, turnId: string): boolean {
    return this.talk.get(sessionId)?.overtaken.has(turnId) ?? false;
  }

  /** The reply to a committed turn that is being written or was finished just now. */
  committed(sessionId: string): Generation | null {
    const running = this.running(sessionId).find(
      (run) => run.committed && !run.beforeHold && !run.done && !run.cancelled,
    );
    if (running) return running;
    const recent = this.recent.get(sessionId);
    return recent?.committed && !recent.beforeHold && this.isRecent(recent) ? recent : null;
  }

  /**
   * True when an uncommitted Anam request is about the turn this reply belongs to.
   *
   * Its own words, or a part of them, always are. Other text can be the last sound of that turn
   * or the first of a new hold. Only a browser that announces holds settles which: its new hold
   * has already retired the reply.
   */
  belongs(text: string, reply: Generation, isComplaint: boolean): boolean {
    const spoken = stripNoise(text);
    if (spoken && repeats(text, reply.userText)) return true;
    return (
      (this.talk.get(reply.sessionId)?.newestHold ?? null) !== null &&
      (isComplaint || !spoken || this.now() - reply.created <= TRAILING_SPEECH_MS)
    );
  }

  /** Take the dropped turn a provider now asks for again, once and only while it is fresh. */
  takeDropped(sessionId: string, matches: (reply: Generation) => boolean): Generation | null {
    const dropped = this.droppedTurns.get(sessionId);
    if (!dropped || !matches(dropped) || this.now() - dropped.created > DROPPED_TURN_MS)
      return null;
    this.droppedTurns.delete(sessionId);
    return dropped;
  }

  /** Keep track of a new reply, and forget what is too old to matter. */
  register(generation: Generation): void {
    const now = this.now();
    for (const [id, recent] of this.recent) if (!this.isRecent(recent)) this.recent.delete(id);
    for (const [id, runs] of this.active) {
      const kept = runs.filter((run) => run.started || now - run.created <= UNSTARTED_TTL_MS);
      if (kept.length) this.active.set(id, kept);
      else this.active.delete(id);
    }
    this.active.set(generation.sessionId, [...this.running(generation.sessionId), generation]);
  }

  /** Forget a reply that was never started. */
  discard(generation: Generation): void {
    const left = this.running(generation.sessionId).filter((run) => run !== generation);
    if (left.length) this.active.set(generation.sessionId, left);
    else this.active.delete(generation.sessionId);
  }

  /** A reply is finished and saved; keep a complete one for a retry. */
  readonly finished = (generation: Generation): void => {
    generation.finishedAt = this.now();
    this.discard(generation);
    if (generation.complete && !generation.retired)
      this.recent.set(generation.sessionId, generation);
  };

  /** End every reply of a session and wait, within limits, until each is saved. */
  async cancelSession(sessionId: string, ms = FINALIZE_TIMEOUT_MS): Promise<void> {
    const recent = this.recent.get(sessionId);
    if (recent) recent.beforeHold = true; // its stream may still be open and report a lost request
    this.recent.delete(sessionId);
    this.talk.delete(sessionId);
    await this.supersede(sessionId, ms);
  }

  /**
   * Retire every reply that a newer turn replaces. What they already said is saved, as cut off,
   * before the newer turn. One that cannot be saved in time counts as finished here: nothing it
   * says later is kept.
   */
  async supersede(sessionId: string, ms = FINALIZE_TIMEOUT_MS): Promise<void> {
    this.droppedTurns.delete(sessionId);
    const runs = this.running(sessionId);
    this.active.delete(sessionId);
    for (const run of runs) run.cancel();
    await Promise.all(
      runs.map(async (run) => {
        if (!(await run.waitFinished(ms))) await run.closeAnswer();
      }),
    );
  }

  /** Retire older replies when the user speaks again in hands-free mode. */
  async supersedeHandsFree(sessionId: string): Promise<void> {
    this.recent.delete(sessionId);
    await this.supersede(sessionId, HANDS_FREE_CUTOFF_MS);
  }

  /** End every reply of every session. */
  async cancelAll(ms = FINALIZE_TIMEOUT_MS): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.cancelSession(id, ms)));
  }

  /** Wait, within limits, until no reply is being written. */
  async waitIdle(ms = FINALIZE_TIMEOUT_MS): Promise<void> {
    const runs = [...this.active.values()].flat().filter((run) => run.running);
    await Promise.all(runs.map((run) => run.waitFinished(ms)));
  }
}
