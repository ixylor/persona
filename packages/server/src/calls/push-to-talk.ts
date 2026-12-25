/** Push to talk: only a turn the browser committed gets a reply. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { addSeconds, attemptKey, type Session } from '../models';
import type { InputMode } from '../persona';
import type { CallCore } from './core';

/** A commit admits one reply within this time. */
const COMMIT_SECONDS = 30;
/** Open commits kept per session; the oldest is dropped beyond this. */
const MAX_COMMITS = 8;

function sameText(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

export class PushToTalk {
  /** Turn ids come from the browser: the logs show only a keyed hash of them. */
  private readonly logKey = randomBytes(32);

  constructor(private readonly core: CallCore) {}

  /**
   * Change a live session under its lock and return its input mode. `change` returns false when
   * there is nothing to save.
   */
  async change(sessionId: string, change: (session: Session) => boolean): Promise<InputMode> {
    return this.core.hold(sessionId, async () => {
      const session = await this.core.live(sessionId);
      if (change(session)) await this.core.store.update(session);
      return session.inputMode;
    });
  }

  setMode(session: Session, mode: InputMode): void {
    session.inputMode = mode;
    if (mode === 'hands_free') session.pttCommits = [];
  }

  /** The user began to talk: what the provider hears from now on is new speech, not an echo. */
  hold(session: Session, turnId: string, seq: number | null): false {
    this.core.state.runs.holdStarted(session.id, turnId, seq);
    return false;
  }

  /** The browser took back a commit it could not deliver: it must admit nothing. */
  cancel(session: Session, turnId: string): void {
    session.pttCommits = session.pttCommits.filter((commit) => commit.turnId !== turnId);
  }

  /** The user finished a turn. Ignored in hands-free mode, where every turn gets a reply. */
  commit(session: Session, turnId: string, textSha256: string): void {
    if (session.inputMode !== 'push_to_talk') return;
    const now = this.core.clock();
    this.cancel(session, turnId);
    session.pttCommits = [
      ...session.pttCommits.filter((commit) => commit.expiresAt > now),
      {
        turnId,
        textSha256,
        expiresAt: addSeconds(now, COMMIT_SECONDS),
        receivedAt: now,
        attemptKey: attemptKey(session),
      },
    ].slice(-MAX_COMMITS);
    this.core.state.runs.turnCommitted(session.id, turnId);
    this.core.log('info', 'ptt.committed', session, { turn_id: this.logId(session.id, turnId) });
  }

  /**
   * Use up the commit for this text and return its turn id, or `null` when there is none. The
   * caller holds the lock of the session.
   */
  async consume(sessionId: string, textSha256: string): Promise<string | null> {
    const session = await this.core.store.get(sessionId);
    if (!session || session.status === 'ended') return null;
    const now = this.core.clock();
    const key = attemptKey(session);
    // The newest one, if the same words were said twice.
    const index = session.pttCommits.findLastIndex(
      (commit) =>
        commit.expiresAt > now &&
        // Changing the provider clears the commits; a custom store may not keep the key.
        ((commit.attemptKey as string | null | undefined) ?? key) === key &&
        sameText(commit.textSha256, textSha256),
    );
    const match = session.pttCommits[index];
    if (!match) return null;
    // Older turns nobody asked about are over: answering one now would reverse the order.
    session.pttCommits = session.pttCommits
      .slice(index + 1)
      .filter((commit) => commit.expiresAt > now);
    await this.core.store.update(session);
    this.core.log('info', 'brain.admitted', session, {
      turn_id: this.logId(sessionId, match.turnId),
      commit_to_brain_ms: match.receivedAt ? now.getTime() - match.receivedAt.getTime() : null,
    });
    return match.turnId;
  }

  private logId(sessionId: string, turnId: string): string {
    return createHmac('sha256', this.logKey).update(`${sessionId}:${turnId}`).digest('hex');
  }
}
