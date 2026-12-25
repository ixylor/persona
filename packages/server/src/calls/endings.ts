/** Ending a call exactly once, whoever asks for it. */
import { together } from '../async';
import { isSessionId } from '../marker';
import { secondsBetween, sessionEvent, type Session } from '../models';
import type { CallCore } from './core';
import { CallStops, refreshCleanup, type StopResult } from './stops';

/** Add the time the avatar was on screen until now. */
export function closeLiveInterval(session: Session, now: Date): void {
  if (session.liveSince === null) return;
  const { deadlineAt } = session;
  const until = deadlineAt !== null && deadlineAt < now ? deadlineAt : now;
  session.liveSeconds += Math.max(0, secondsBetween(session.liveSince, until));
  session.liveSince = null;
}

export class CallEndings {
  readonly stops: CallStops;

  constructor(private readonly core: CallCore) {
    this.stops = new CallStops(core, (session) => {
      this.notifyEnded(session);
    });
  }

  /** End a session by its id; `null` when the store has none. */
  async endById(sessionId: string, reason = ''): Promise<StopResult | null> {
    if (!isSessionId(sessionId)) return null;
    return this.core.hold(sessionId, async () => {
      const session = await this.core.store.get(sessionId);
      if (!session) return null;
      // At the time limit the browser ends the call a moment before the watchdog would.
      const isAtLimit = session.deadlineAt !== null && this.core.secondsLeft(session) <= 2;
      return this.end(session, reason || (isAtLimit ? 'deadline' : 'ended'));
    });
  }

  /**
   * End a session and stop its providers. The caller holds its lock. Repeating it only goes on
   * with the stops. With `settle: false` the stops are left to somebody else.
   */
  async end(
    session: Session,
    reason: string,
    options: { settle?: boolean } = {},
  ): Promise<StopResult> {
    const { state } = this.core;
    const settle = (): Promise<StopResult> =>
      options.settle === false ? Promise.resolve('pending') : this.stops.settle(session);
    if (session.status === 'ended') return settle();
    state.oldBrowsers.delete(session.id);
    await state.runs.cancelSession(session.id);
    try {
      await this.markEnded(session, reason);
    } catch (error) {
      // The store is failing, but the call must not go on, and cost money, for that.
      state.unreportedEnds.add(session.id);
      await together(session.attempts.map((attempt) => this.stops.stop(session, attempt, reason)));
      throw error;
    }
    state.unreportedEnds.delete(session.id);
    this.core.log('info', 'session.ended', session, { reason });
    if (session.lines.length)
      this.core.log('warn', 'say.not_spoken', session, { lines: session.lines.length });
    try {
      return await settle();
    } finally {
      this.notifyEnded(session);
    }
  }

  /**
   * Store "ended, still to be stopped" before any provider is asked, so a stop that is interrupted
   * leaves the session for the sweeper.
   */
  async markEnded(session: Session, reason: string): Promise<void> {
    session.status = 'ended';
    session.endReason = reason;
    closeLiveInterval(session, this.core.clock());
    const last = session.attempts.at(-1);
    if (last) last.endReason ??= reason;
    refreshCleanup(session);
    await this.core.store.update(session);
  }

  private notifyEnded(session: Session): void {
    const used = session.attempts.filter(({ created }) => created).map(({ provider }) => provider);
    this.core.notify(
      session.id,
      sessionEvent('ended', {
        reason: session.endReason,
        seconds: session.liveSeconds,
        providers: [...new Set(used)],
      }),
    );
  }
}
