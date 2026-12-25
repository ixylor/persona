/** Stopping provider calls, until each stop is confirmed. */
import { errorClass, monotonic, sleep, together, withTimeout } from '../async';
import { logEvent } from '../logging';
import { secondsBetween, sessionEvent, type Attempt, type Session } from '../models';
import type { ProviderName } from '../persona';
import { ANAM_TOKEN_SECONDS } from '../providers/anam';
import type { CallCore } from './core';

/** What became of the stops of a session. */
export type StopResult = 'confirmed' | 'pending';

/** Time after an unused provider token expired before its attempt may be given up. */
const UNOPENED_GRACE_SECONDS = 60;

export function isSettled(attempt: Attempt): boolean {
  return attempt.stopState === 'confirmed' || attempt.stopState === 'abandoned';
}

/** Note whether any provider call of a session still has to be stopped. */
export function refreshCleanup(session: Session): void {
  session.needsCleanup = session.attempts.some(
    ({ stopState }) =>
      stopState === 'pending' ||
      stopState === 'failed' ||
      (stopState === 'none' && session.status === 'ended'),
  );
}

export class CallStops {
  constructor(
    private readonly core: CallCore,
    /** Called when the end of a session was stored at last. */
    private readonly onStoredEnd: (session: Session) => void,
  ) {}

  /** Stop the newest attempt for a failover. A provider that is down never holds it up for long. */
  async stopCurrent(session: Session, reason: string): Promise<void> {
    const attempt = session.attempts.at(-1);
    if (attempt)
      await this.stop(session, attempt, reason, monotonic() + this.core.timings.failoverStopMs);
    refreshCleanup(session);
    await this.core.store.update(session);
  }

  /**
   * Stop one attempt, with a few tries; true once the provider confirmed it.
   *
   * An unclear or failed stop stays `failed`, and one whose provider id is not known yet stays
   * `pending`: the sweeper goes on with both. All tries share one deadline.
   */
  async stop(session: Session, attempt: Attempt, reason: string, until?: number): Promise<boolean> {
    if (isSettled(attempt)) return true;
    attempt.endReason ??= reason;
    attempt.stopState = 'pending';
    const id = attempt.providerSessionId;
    if (id === null) {
      this.core.log('info', 'provider.stop.awaiting_id', session, { stopping: attempt });
      return false;
    }
    this.core.log('info', 'provider.stop.requested', session, { stopping: attempt });
    const { stopRetryMs, cleanupDeadlineMs } = this.core.timings;
    const deadline = until ?? monotonic() + cleanupDeadlineMs;
    const delays = stopRetryMs.length ? stopRetryMs : [0];
    for (const [index, delay] of delays.entries()) {
      try {
        await withTimeout(this.core.adapter(attempt.provider).stop(id), deadline - monotonic());
        attempt.stopState = 'confirmed';
        attempt.endedAt = this.core.clock();
        this.core.log('info', 'provider.stop.ok', session, { stopping: attempt });
        if (attempt.provider === 'anam') this.core.background(this.readTranscript(session.id, id));
        return true;
      } catch (error) {
        this.core.log('error', 'provider.stop.failed', session, {
          stopping: attempt,
          error_class: errorClass(error),
          try_number: index + 1,
        });
        if (index + 1 < delays.length) {
          if (deadline - monotonic() <= delay) break;
          await sleep(delay);
        }
      }
    }
    attempt.stopState = 'failed';
    return false;
  }

  /**
   * Finish the stops of a session. An attempt without a provider id may still turn up, so it is
   * given up only when it cannot exist: its time is over, or its token expired and a complete
   * listing taken afterwards does not show it.
   */
  async settle(session: Session): Promise<StopResult> {
    const { store, state, timings } = this.core;
    const deadline = monotonic() + timings.cleanupDeadlineMs;
    // Together: a provider that is down must not use up the time to stop another.
    await together(
      session.attempts.map((attempt) => this.settleAttempt(session, attempt, deadline)),
    );
    refreshCleanup(session);
    await store.update(session);
    if (session.status === 'ended' && state.unreportedEnds.delete(session.id))
      this.onStoredEnd(session);
    return session.needsCleanup ? 'pending' : 'confirmed';
  }

  private async settleAttempt(session: Session, attempt: Attempt, deadline: number): Promise<void> {
    if (isSettled(attempt)) return;
    const isLive =
      session.status !== 'ended' &&
      attempt === session.attempts.at(-1) &&
      attempt.stopState === 'none';
    if (isLive) return;
    const now = this.core.clock();
    const age = secondsBetween(attempt.startedAt, now);
    const isExpired = age > ANAM_TOKEN_SECONDS + session.persona.maxSessionSeconds + 60;
    const listedAt = this.core.state.listedAt.get(attempt.provider);
    const wasNeverOpened =
      attempt.provider === 'anam' &&
      listedAt !== undefined &&
      secondsBetween(attempt.startedAt, listedAt) > ANAM_TOKEN_SECONDS + UNOPENED_GRACE_SECONDS;
    const giveUp = (): void => {
      attempt.stopState = 'abandoned';
      attempt.endedAt = now;
    };
    if (attempt.providerSessionId === null && (isExpired || wasNeverOpened)) {
      giveUp();
      this.core.log('info', 'provider.stop.abandoned_unbound', session, { stopping: attempt });
      return;
    }
    const isStopped = await this.stop(session, attempt, attempt.endReason ?? 'cleanup', deadline);
    if (!isStopped && isExpired) {
      // Never confirmed, for example because Anam answers 404 for a call it still lists. The
      // provider's own limit has ended it by now.
      giveUp();
      this.core.log('warn', 'provider.stop.expired', session, { provider: attempt.provider });
    }
  }

  /**
   * Stop a call that is proven ours but belongs to no attempt. It is not recorded, so attempt
   * numbers stay stable; the next listing finds it again if this fails.
   */
  async stopStray(sessionId: string, provider: ProviderName, id: string): Promise<void> {
    const about = { session_id: sessionId, provider };
    try {
      await withTimeout(this.core.adapter(provider).stop(id), this.core.timings.cleanupDeadlineMs);
    } catch (error) {
      this.core.logFailure('sweeper.orphan_stop_failed', error, about);
      return;
    }
    logEvent(this.core.logger, 'warn', 'sweeper.orphan_ended', about);
    this.core.notify(null, sessionEvent('orphan_ended'));
  }

  private async readTranscript(sessionId: string, id: string): Promise<void> {
    try {
      const turns = (await this.core.adapter('anam').fetchTranscript(id)) ?? [];
      for (const turn of turns)
        await this.core.store.appendTurn(sessionId, { ...turn, source: 'provider' });
    } catch (error) {
      this.core.logFailure('provider.transcript.failed', error, {
        session_id: sessionId,
        provider: 'anam',
      });
    }
  }
}
