/** Moving a call to another provider, or back to the same one after a lost connection. */
import { CancelledError } from '../async';
import { DeadlineReachedError, HttpError, SessionStartError } from '../errors';
import { SessionGrant, sessionEvent, type FailoverRequest, type Session } from '../models';
import { resolvedOrder, type ProviderName } from '../persona';
import { MIN_PROVIDER_SECONDS } from '../providers/tavus';
import { callOver, type CallCore } from './core';
import { closeLiveInterval, type CallEndings } from './endings';
import { BudgetExceededError } from './limits';
import type { CallStarts } from './starts';

/** Longest time a manual switch may need to end the old reply and provider first. */
const SWITCH_MARGIN_SECONDS = 15;
const MAX_REJOINS = 5;
/** Reasons of the browser that are safe to log. */
const KNOWN_REASONS: ReadonlySet<string> = new Set([
  'manual',
  'stall',
  'start_timeout',
  'media_stall',
  'provider_error',
  'disconnect',
  'adapter_error',
  'start_failed',
  'transport_lost',
  'network',
  'provider_down',
  'daily_error',
  'replica_left',
  'auth_failed',
  'quota',
]);

/** Body of a failover request. */
export interface FailoverBody {
  fromProvider: string;
  reason: string;
  target: string | null;
  /** Attempt the browser was given last. */
  expectedAttempt: number | null;
}

function refuse(status: number, error: string): never {
  throw new HttpError(status, { error });
}

function sameRequest(a: FailoverRequest | null, b: FailoverRequest): boolean {
  return (
    a !== null &&
    a.attempt === b.attempt &&
    a.fromProvider === b.fromProvider &&
    a.reason === b.reason &&
    a.target === b.target
  );
}

/** What a request asks for, after comparing it with the state of the call. */
interface Plan {
  request: FailoverRequest;
  /** Go back to the same provider: only the connection was lost. */
  isRejoin: boolean;
  /** The user asked for it; the provider works. */
  isManual: boolean;
  order: ProviderName[];
  /** Position of the present provider in the order. */
  index: number;
  /** Providers to try, in order. */
  next: ProviderName[];
}

export class Failovers {
  constructor(
    private readonly core: CallCore,
    private readonly starts: CallStarts,
    private readonly endings: CallEndings,
  ) {}

  async failover(sessionId: string, body: FailoverBody, token: string): Promise<SessionGrant> {
    return this.core.hold(sessionId, async () => {
      const session = await this.core.live(sessionId);
      const plan = await this.plan(session, body);
      if (plan === 'repeated') {
        const cached = session.grants[body.fromProvider];
        if (cached) return new SessionGrant(cached, token);
        refuse(409, 'stale_attempt');
      }
      return this.move(session, body, plan, token);
    });
  }

  /** Decide what to do. Whatever is refused here leaves the call as it is. */
  private async plan(session: Session, body: FailoverBody): Promise<Plan | 'repeated'> {
    const { limits, clock } = this.core;
    const { fromProvider, reason, target, expectedAttempt } = body;
    let isRejoin = reason === 'network';
    if (isRejoin && (target !== fromProvider || expectedAttempt === null))
      refuse(409, 'no_provider_left');
    if (session.reconnectUntil !== null) {
      const now = clock();
      if (session.deadlineAt !== null && now >= session.deadlineAt)
        await this.endCall(session, 'deadline');
      if (now >= session.reconnectUntil) await this.endCall(session, 'heartbeat_lost');
      // The provider was stopped because the user was away, whatever the browser saw of it: that
      // is no reason to change the provider.
      isRejoin ||= reason !== 'provider_down' && reason !== 'manual';
    }
    const cached = Object.hasOwn(session.grants, fromProvider)
      ? session.grants[fromProvider]
      : undefined;
    const attempt = session.grantedAttempt || session.attempts.length;
    const asked = expectedAttempt ?? attempt;
    const request: FailoverRequest = { attempt: asked, fromProvider, reason, target };
    const isRepeated = sameRequest(session.failoverRequest, request);
    // The answer to this request was lost, and its attempt was stopped meanwhile.
    const isOvertaken = asked !== attempt && isRepeated && session.reconnectUntil !== null;
    if (asked !== attempt && !isOvertaken) {
      const isCurrent =
        cached?.attempt === attempt &&
        cached.provider === session.provider &&
        session.attempts.at(-1)?.stopState === 'none';
      if (!isRepeated || !isCurrent) refuse(409, 'stale_attempt');
      return 'repeated';
    }
    if (session.provider !== fromProvider) {
      if (expectedAttempt === null && cached) return 'repeated';
      if (!isOvertaken) refuse(409, 'provider_mismatch');
      isRejoin = true; // the switch was made already: return to its provider
    }
    const isManual = reason === 'manual' && !isRejoin;
    if (isRejoin && session.rejoins >= MAX_REJOINS) refuse(429, 'rejoin_limit_reached');
    if (isManual && session.manualSwitches >= limits.maxSwitchesPerSession)
      refuse(429, 'switch_limit_reached');
    // A refused manual switch leaves the call running, so refuse it before anything is stopped:
    // also when the time would run out while the old provider stops.
    const needed = MIN_PROVIDER_SECONDS + (isManual ? SWITCH_MARGIN_SECONDS : 0);
    if (this.core.secondsLeft(session) < needed) refuse(409, 'deadline_reached');
    const order = resolvedOrder(session.persona);
    const index = order.indexOf(session.provider);
    const next = nextProviders(session.provider, order, { isRejoin, isManual, target });
    if (next.length === 0) {
      if (!isManual && target === null) this.core.log('warn', 'network.provider_down', session);
      refuse(409, 'no_provider_left');
    }
    return { request, isRejoin, isManual, order, index, next };
  }

  private async endCall(session: Session, reason: string): Promise<never> {
    await this.endings.end(session, reason);
    throw callOver(session);
  }

  /** Stop the present attempt and start the next one. */
  private async move(
    session: Session,
    body: FailoverBody,
    plan: Plan,
    token: string,
  ): Promise<SessionGrant> {
    const { store, state } = this.core;
    const { isRejoin, isManual, order, index } = plan;
    const isLast = index === order.length - 1;
    if (isManual) session.manualSwitches += 1;
    if (isRejoin) session.rejoins += 1;
    if (isManual || isRejoin) await store.update(session);
    else this.core.log('warn', 'network.provider_down', session);
    this.core.log('warn', 'failover.triggered', session, {
      reason: KNOWN_REASONS.has(body.reason) ? body.reason : 'other',
    });
    // Replies belong to the old attempt: cut them off before switching.
    await state.runs.cancelSession(session.id);
    session.pttCommits = [];
    closeLiveInterval(session, this.core.clock());
    session.failoverRequest = plan.request;
    await this.endings.stops.stopCurrent(session, body.reason);
    for (const provider of plan.next) {
      let grant: SessionGrant;
      try {
        grant = await this.starts.start(session, provider, token, {
          fromProvider: body.fromProvider,
        });
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          this.core.log('warn', 'failover.budget_exceeded', session);
          refuse(429, 'budget_exceeded');
        }
        if (error instanceof SessionStartError) {
          // It may have started: that attempt is counted and looked for until it is settled. The
          // provider is down, and the next one can still help.
          if (isRejoin && error.code === 'providers_failed' && !isLast) break;
          return await this.refuseStart(session, error, isManual);
        }
        if (error instanceof CancelledError) {
          await this.starts.endFailedStart(session, { notify: true });
          throw error;
        }
        this.core.logStartFailure(session, provider, error);
        continue;
      }
      if (isRejoin) this.core.log('warn', 'network.rejoined', session);
      this.core.log('info', 'failover.completed', session);
      this.core.notify(
        session.id,
        sessionEvent('failover', {
          provider,
          fromProvider: order[index] ?? null,
          reason: body.reason,
        }),
      );
      return grant;
    }
    if (isRejoin) {
      this.core.log('warn', 'network.provider_down', session);
      if (isLast) await this.endings.end(session, 'start_failed');
      else if (session.reconnectUntil !== null) {
        // The browser can ask for the next provider now.
        session.reconnectUntil = null;
        session.networkBack = false;
        await store.update(session);
      }
    }
    return refuse(502, 'providers_failed');
  }

  private async refuseStart(
    session: Session,
    error: SessionStartError,
    isManual: boolean,
  ): Promise<never> {
    const isOutOfTime = isManual && error instanceof DeadlineReachedError;
    if (
      isOutOfTime ||
      error.code === 'providers_failed' ||
      error.code === 'session_store_unavailable'
    )
      await this.starts.endFailedStart(session, { notify: true });
    // Unlike an early refusal, the old provider is already stopped.
    if (isOutOfTime) refuse(409, 'switch_out_of_time');
    throw new HttpError(error.httpStatus, error.toJSON());
  }
}

/** The providers to try, in order. Throws when the wanted one is not possible. */
function nextProviders(
  current: ProviderName,
  order: readonly ProviderName[],
  wish: { isRejoin: boolean; isManual: boolean; target: string | null },
): ProviderName[] {
  if (wish.isRejoin) return [current];
  const index = order.indexOf(current);
  const later = order.slice(index + 1);
  if (wish.target !== null) {
    const allowed = wish.isManual ? order.filter((name) => name !== current) : later;
    const target = allowed.find((name) => name === wish.target);
    return target ? [target] : [];
  }
  return wish.isManual && later.length === 0 ? order.slice(0, index).reverse() : later;
}
