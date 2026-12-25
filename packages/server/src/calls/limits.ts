/** How many calls may run at once. */
import { logEvent } from '../logging';
import { newAttempt, type Attempt, type Session, type StopState } from '../models';
import type { ProviderName } from '../persona';
import type { CallCore } from './core';

/** Another provider call would exceed `maxConcurrentSessions`. */
export class BudgetExceededError extends Error {
  override readonly name = 'BudgetExceededError';
}

/** True while a provider call may still cost money. */
export function mayCost(state: StopState): boolean {
  return state === 'none' || state === 'pending' || state === 'failed';
}

/**
 * True for an ended session whose Anam call nobody opened, as far as we know.
 *
 * It keeps its place in the global budget until that is certain, but one of them must not lock its
 * user out: starting, cancelling and starting again is normal. A Tavus call without an id may well
 * be running, so it counts.
 */
function isUnopened(session: Session): boolean {
  const open = session.attempts.filter((attempt) => mayCost(attempt.stopState));
  return (
    session.status === 'ended' &&
    open.length === 1 &&
    open[0]?.provider === 'anam' &&
    open[0].providerSessionId === null
  );
}

export class CallLimits {
  private hasWarned = false;

  constructor(private readonly core: CallCore) {}

  /**
   * Provider calls that may still cost money, over all sessions. A session that switched while its
   * old call is not stopped yet counts twice. One that is starting, or waits for its browser to
   * come back, holds a place too.
   */
  private outstanding(active: readonly Session[], startingId: string | null = null): number {
    return active.reduce((count, session) => {
      const attempts = session.attempts.filter((attempt) => mayCost(attempt.stopState)).length;
      const isReserved =
        session.id !== startingId &&
        (session.status === 'starting' ||
          (session.status === 'active' && session.reconnectUntil !== null));
      return count + Math.max(attempts, Number(isReserved));
    }, 0);
  }

  /** Reserve a place for a new session before any provider work, or say why not. */
  async admit(session: Session): Promise<'user_session_limit' | 'budget_exceeded' | null> {
    const { store, state, limits } = this.core;
    const perUser = limits.maxSessionsPerUser;
    const userId = session.auth?.user_id;
    if (perUser !== null && typeof userId !== 'string' && !this.hasWarned) {
      this.hasWarned = true;
      logEvent(this.core.logger, 'warn', 'security.user_id_missing');
    }
    return state.budget.run(async () => {
      const active = await store.listActive();
      if (perUser !== null && typeof userId === 'string') {
        const own = active.filter((other) => other.auth?.user_id === userId);
        const claimed = new Set([...state.claims.values()].map((claim) => claim.sessionId));
        const isForgiven = own.some((other) => isUnopened(other) && !claimed.has(other.id));
        if (own.length - Number(isForgiven) >= perUser) return 'user_session_limit';
      }
      // `reserve` repeats this check when it records each attempt.
      if (this.outstanding(active) >= limits.maxConcurrentSessions) return 'budget_exceeded';
      await store.create(session);
      return null;
    });
  }

  /**
   * Record a new attempt before the provider is asked for anything. Checking the budget and saving
   * the attempt is one step, so calls that start together never exceed it, and cleanup finds the
   * attempt even if the request dies.
   */
  async reserve(session: Session, provider: ProviderName): Promise<Attempt> {
    const { store, state, limits, clock } = this.core;
    return state.budget.run(async () => {
      const active = await store.listActive();
      if (this.outstanding(active, session.id) >= limits.maxConcurrentSessions)
        throw new BudgetExceededError('The session limit was reached');
      const attempt = newAttempt(provider, clock());
      session.attempts.push(attempt);
      await store.update(session);
      return attempt;
    });
  }
}
