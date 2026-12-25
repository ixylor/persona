/** Tying an Anam call the browser reports to the attempt it belongs to. */
import { errorClass, sleep } from '../async';
import { HttpError } from '../errors';
import { addSeconds, type Session } from '../models';
import type { CallCore } from './core';
import { refreshCleanup, type CallStops } from './stops';

/** Reported calls of one session that are verified in the background at a time. */
const MAX_CLAIMS = 4;
/** Least time between two questions to Anam about one session. */
const LOOKUP_INTERVAL_SECONDS = 2;

export class AnamClaims {
  constructor(
    private readonly core: CallCore,
    private readonly stops: CallStops,
  ) {}

  /**
   * Bind a reported call to its attempt. The browser is not trusted: only a call that Anam says
   * carries this session's marks is ever bound, so a foreign call can never be stopped.
   */
  async report(sessionId: string, id: string): Promise<void> {
    await this.core.hold(sessionId, async () => {
      try {
        await this.bind(sessionId, id);
      } catch (error) {
        if (error instanceof HttpError && error.status === 503) this.keep(sessionId, id);
        throw error;
      }
    });
  }

  /** The caller holds the lock of the session. */
  private async bind(sessionId: string, id: string): Promise<void> {
    const session = await this.core.store.get(sessionId);
    if (!session) throw new HttpError(404, { error: 'session_not_found' });
    const attempts = session.attempts.filter(({ provider }) => provider === 'anam');
    if (attempts.some((attempt) => attempt.providerSessionId === id)) return;
    if (!attempts.some((attempt) => attempt.providerSessionId === null))
      throw new HttpError(409, { error: 'provider_mismatch' });
    // The marker ties even a late report to its original attempt.
    const key = await this.lookUp(session, id);
    if (key === null) {
      this.core.log('warn', 'security.provider_session.foreign_rejected', session, {
        provider: 'anam',
      });
      throw new HttpError(403, { error: 'not_owned' });
    }
    const target = attempts.find((attempt) => attempt.key === key);
    if (!target) {
      // Ours by both marks, yet no attempt has this key, so it cannot be the live one.
      this.core.log('info', 'provider_session.unknown_attempt', session, { provider: 'anam' });
      await this.stops.stopStray(session.id, 'anam', id);
      return;
    }
    if (target.providerSessionId !== null) {
      this.core.log('warn', 'provider_session.binding_conflict', session, { provider: 'anam' });
      throw new HttpError(409, { error: 'provider_mismatch' });
    }
    target.providerSessionId = id;
    if (target.stopState === 'abandoned') target.stopState = 'pending'; // it exists after all
    const isLive =
      target === session.attempts.at(-1) &&
      session.status !== 'ended' &&
      target.stopState === 'none';
    if (!isLive) await this.stops.stop(session, target, target.endReason ?? 'superseded');
    refreshCleanup(session);
    await this.core.store.update(session);
  }

  /**
   * Go on verifying a call that Anam does not show yet. The browser tries again too, but it may be
   * gone: a call that ended within seconds would then keep its user's place until its token expired.
   */
  private keep(sessionId: string, id: string): void {
    const { claims } = this.core.state;
    const key = `${sessionId}|${id}`;
    const open = [...claims.values()].filter((claim) => claim.sessionId === sessionId).length;
    if (claims.has(key) || open >= MAX_CLAIMS) return;
    const done = this.verify(sessionId, id).finally(() => claims.delete(key));
    claims.set(key, { sessionId, done });
    this.core.background(done);
  }

  private async verify(sessionId: string, id: string): Promise<void> {
    const closing = this.core.closing.signal;
    for (const delay of this.core.timings.claimDelaysMs) {
      try {
        await sleep(delay, closing);
      } catch {
        return; // the server stops
      }
      try {
        await this.core.hold(sessionId, async () => {
          if (closing.aborted) return;
          this.core.state.anamLookups.delete(sessionId);
          await this.bind(sessionId, id);
        });
        return;
      } catch (error) {
        if (error instanceof HttpError) {
          if (error.status === 503) continue;
        } else
          this.core.logFailure('provider_session.claim_failed', error, { session_id: sessionId });
        return; // the sweeper still covers the attempt
      }
    }
  }

  /**
   * Ask Anam which attempt a call belongs to. The newest answer of each session, also a failure,
   * holds for two seconds, so a browser cannot make this server flood Anam.
   */
  private async lookUp(session: Session, id: string): Promise<string | null> {
    const { anamLookups } = this.core.state;
    const now = this.core.clock();
    for (const [sessionId, { expiresAt }] of anamLookups)
      if (expiresAt <= now) anamLookups.delete(sessionId);
    let lookup = anamLookups.get(session.id);
    if (!lookup) {
      let key: string | null = null;
      let failed = false;
      try {
        key = await this.core.adapter('anam').ownedAttempt(id, session.id);
      } catch (error) {
        failed = true;
        this.core.log('warn', 'provider_session.unverifiable', session, {
          provider: 'anam',
          error_class: errorClass(error),
        });
      }
      const expiresAt = addSeconds(this.core.clock(), LOOKUP_INTERVAL_SECONDS);
      lookup = { providerId: id, expiresAt, key, failed };
      anamLookups.set(session.id, lookup);
    }
    if (lookup.providerId !== id || lookup.failed)
      throw new HttpError(503, { error: 'ownership_unverifiable' });
    return lookup.key;
  }
}
