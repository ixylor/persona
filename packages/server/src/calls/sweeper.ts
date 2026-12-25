/** The watchdog: ends calls nobody uses and stops provider calls that must not run. */
import { forEachLimited, withTimeout } from '../async';
import { logEvent } from '../logging';
import { isSessionId } from '../marker';
import { addSeconds, secondsBetween, sessionEvent, type Session } from '../models';
import { MAX_SESSION_SECONDS, type ProviderName } from '../persona';
import { IncompleteListingError, type OwnedCall, type ProviderAdapter } from '../providers/base';
import type { CallCore } from './core';
import { closeLiveInterval, type CallEndings } from './endings';
import { endingSoon } from './heartbeats';
import { refreshCleanup } from './stops';

/** A session still `starting` after this time has no request behind it any more. */
const START_EXPIRY_SECONDS = 120;
/** Least time between listings while an attempt has no provider id. */
const DISCOVERY_INTERVAL_SECONDS = 30;
/** Time between listings when nothing is missing. */
const LISTING_INTERVAL_SECONDS = 300;
/** Age after which a call no session knows cannot belong to another server either. */
const STALE_CALL_SECONDS = MAX_SESSION_SECONDS + 120;

export class Sweeper {
  constructor(
    private readonly core: CallCore,
    private readonly endings: CallEndings,
  ) {}

  /** One complete pass. */
  async sweep(): Promise<void> {
    await this.sweepSessions();
    await this.sweepProviders();
  }

  /**
   * End sessions without a heartbeat or past their limit, and go on with open stops. Several at a
   * time and each on its own: one that fails never holds up the others.
   */
  async sweepSessions(): Promise<void> {
    const { state, store, clock } = this.core;
    let sessions: Session[];
    try {
      sessions = await store.listActive();
    } catch (error) {
      state.hasStoreFailed = true;
      throw error;
    }
    if (state.hasStoreFailed) {
      // No heartbeat could be recorded meanwhile: that is not the browsers' silence.
      state.hasStoreFailed = false;
      state.storeBackAt = clock();
    }
    await forEachLimited(sessions, this.core.timings.cleanupConcurrency, async ({ id }) => {
      try {
        await this.core.hold(id, () => this.sweepSession(id));
      } catch (error) {
        this.core.logFailure('sweeper.session.failed', error, { session_id: id });
      }
    });
  }

  private async sweepSession(sessionId: string): Promise<void> {
    const session = await this.core.store.get(sessionId);
    if (!session) return;
    const reason = await this.reasonToEnd(session);
    if (reason === 'waiting') return;
    if (reason === null) {
      if (session.status === 'ended' || session.needsCleanup)
        await this.endings.stops.settle(session);
      return;
    }
    if (reason === 'heartbeat_lost') {
      this.core.log('warn', 'watchdog.heartbeat_lost', session);
      if (session.reconnectUntil === null) this.core.log('warn', 'network.lost', session);
    }
    await this.endings.end(session, reason);
  }

  private async reasonToEnd(session: Session): Promise<string | null> {
    const { state, limits, clock, store } = this.core;
    const now = clock();
    // Its end could not be stored, so for the store it still runs.
    if (state.unreportedEnds.has(session.id) && session.status !== 'ended') return 'end_retried';
    if (session.status === 'starting')
      // A start holds the lock of its session all the time, so nobody works on this one.
      return secondsBetween(session.createdAt, now) > START_EXPIRY_SECONDS ? 'start_expired' : null;
    if (session.status !== 'active') return null;
    if (session.deadlineAt !== null && now >= session.deadlineAt) return 'deadline';
    if (session.reconnectUntil !== null) {
      if (now >= session.reconnectUntil) return 'heartbeat_lost';
      if (session.attempts.at(-1)?.stopState === 'none')
        await this.endings.stops.stopCurrent(session, 'heartbeat_lost');
    } else if (this.silence(session, now) > limits.heartbeatTimeoutSeconds) {
      if (!session.canRejoin || !limits.reconnectSeconds || session.attempts.length === 0)
        return 'heartbeat_lost';
      await this.waitForBrowser(session, now);
      return 'waiting';
    }
    const ending = session.endingSoonReported ? null : endingSoon(this.core, session);
    if (ending !== null) {
      session.endingSoonReported = true;
      await store.update(session);
      this.core.notify(session.id, sessionEvent('ending_soon', { endsInSeconds: ending }));
    }
    return null;
  }

  /** Seconds without a heartbeat that could have been recorded. */
  private silence({ lastHeartbeatAt }: Session, now: Date): number {
    const { storeBackAt } = this.core.state;
    const since = storeBackAt && storeBackAt > lastHeartbeatAt ? storeBackAt : lastHeartbeatAt;
    return secondsBetween(since, now);
  }

  /** Stop the provider, but keep the session for a browser that can come back. */
  private async waitForBrowser(session: Session, now: Date): Promise<void> {
    const { state, limits, clock, store } = this.core;
    const seconds = Math.min(limits.reconnectSeconds, this.core.secondsLeft(session));
    const until = addSeconds(now, seconds);
    session.reconnectUntil = until;
    closeLiveInterval(session, clock());
    await store.update(session);
    await state.runs.cancelSession(session.id);
    await this.endings.stops.stopCurrent(session, 'heartbeat_lost');
    this.core.log('warn', 'network.lost', session);
    const endsInSeconds = Math.max(0, secondsBetween(clock(), until));
    this.core.notify(session.id, sessionEvent('network_lost', { endsInSeconds }));
  }

  /** List the providers' calls when it is time to, sooner while an attempt has no id. */
  async discover(): Promise<void> {
    const { lastDiscovery } = this.core.state;
    const elapsed =
      lastDiscovery === null ? Infinity : secondsBetween(lastDiscovery, this.core.clock());
    const isMissingOne = async (): Promise<boolean> =>
      (await this.core.store.listActive()).some(({ attempts }) =>
        attempts.some(
          ({ providerSessionId, stopState }) =>
            providerSessionId === null && (stopState === 'pending' || stopState === 'failed'),
        ),
      );
    if (
      elapsed >= LISTING_INTERVAL_SECONDS ||
      (elapsed >= DISCOVERY_INTERVAL_SECONDS && (await isMissingOne()))
    )
      await this.sweepProviders();
  }

  /**
   * Compare the providers' open calls with the store, and stop what must not run.
   *
   * Only calls with both of our marks are listed, so those of other apps are never touched. A call
   * of a known session is stopped unless it is the live attempt. One of an unknown session may
   * belong to another server with the same keys, so it is stopped only when it is older than any
   * call can be.
   */
  async sweepProviders(): Promise<void> {
    const { state, adapters, clock } = this.core;
    const listedAt = clock();
    state.lastDiscovery = listedAt;
    const listings = await Promise.all(
      [...adapters].map(async ([provider, adapter]) => ({
        provider,
        adapter,
        ...(await this.list(provider, adapter)),
      })),
    );
    for (const { provider, adapter, calls, isComplete } of listings) {
      if (calls === null) continue;
      let isDone = isComplete;
      await forEachLimited(calls, this.core.timings.cleanupConcurrency, async (call) => {
        try {
          await this.compare(provider, call);
        } catch (error) {
          isDone = false;
          this.core.logFailure('sweeper.reconcile_failed', error, {
            session_id: call.sessionId,
            provider,
          });
        }
      });
      if (adapter.filteredListing && !(await this.isProven(provider, calls))) isDone = false;
      if (isDone) state.listedAt.set(provider, listedAt);
    }
  }

  private async list(
    provider: ProviderName,
    adapter: ProviderAdapter,
  ): Promise<{ calls: OwnedCall[] | null; isComplete: boolean }> {
    try {
      const calls = await withTimeout(adapter.listActive(), this.core.timings.listingTimeoutMs);
      return { calls, isComplete: true };
    } catch (error) {
      this.core.logFailure('sweeper.list.failed', error, { provider });
      return {
        calls: error instanceof IncompleteListingError ? error.items : null,
        isComplete: false,
      };
    }
  }

  /**
   * A listing filtered by key proves that a call is absent only once it has shown one of this
   * server: with a wrong key id it never does.
   */
  private async isProven(provider: ProviderName, calls: readonly OwnedCall[]): Promise<boolean> {
    const { provenListings } = this.core.state;
    for (const { sessionId } of calls) {
      if (provenListings.has(provider)) break;
      if ((await this.core.store.get(sessionId)) !== null) provenListings.add(provider);
    }
    return provenListings.has(provider);
  }

  private async compare(provider: ProviderName, call: OwnedCall): Promise<void> {
    const { sessionId, providerSessionId } = call;
    if (isSessionId(sessionId) && (await this.core.store.get(sessionId)) !== null) {
      await this.core.hold(sessionId, () => this.compareKnown(provider, call));
      return;
    }
    const { createdAt } = call;
    if (createdAt === null || secondsBetween(createdAt, this.core.clock()) <= STALE_CALL_SECONDS) {
      logEvent(this.core.logger, 'info', 'sweeper.untracked_session', {
        session_id: sessionId,
        provider,
      });
      return;
    }
    await this.endings.stops.stopStray(sessionId, provider, providerSessionId);
  }

  private async compareKnown(provider: ProviderName, call: OwnedCall): Promise<void> {
    const { store } = this.core;
    const { stops } = this.endings;
    const { providerSessionId: id, attemptKey: key } = call;
    const session = await store.get(call.sessionId);
    if (!session) return;
    const own = session.attempts.filter((attempt) => attempt.provider === provider);
    let attempt = own.find(({ providerSessionId }) => providerSessionId === id);
    if (!attempt && key !== null) {
      attempt = own.find((other) => other.key === key && other.providerSessionId === null);
      if (attempt) {
        attempt.providerSessionId = id;
        if (attempt.stopState === 'abandoned') attempt.stopState = 'pending'; // it exists after all
        this.core.log('info', 'sweeper.attempt_bound', session, { provider });
      }
    }
    if (!attempt) {
      if (key === null && session.status !== 'ended') {
        // A marker without an attempt key could be the live attempt: keep it.
        this.core.log('info', 'sweeper.unkeyed_session', session, { provider });
        return;
      }
      await stops.stopStray(session.id, provider, id);
      return;
    }
    const isLive =
      session.status !== 'ended' &&
      session.reconnectUntil === null &&
      attempt === session.attempts.at(-1) &&
      attempt.stopState === 'none';
    // A confirmed stop may still be listed for a moment.
    if (!isLive && attempt.stopState !== 'confirmed') {
      await stops.stop(session, attempt, attempt.endReason ?? 'reconciled');
      refreshCleanup(session);
    }
    await store.update(session);
  }
}
