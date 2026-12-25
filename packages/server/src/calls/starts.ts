/** Starting a provider for a call, and cleaning up after a start that failed. */
import { abortable, CancelledError, errorClass, withTimeout } from '../async';
import { DeadlineReachedError, SessionStartError } from '../errors';
import { InvalidResponseError } from '../http';
import {
  secondsBetween,
  SessionGrant,
  type Attempt,
  type AttemptGrant,
  type Credentials,
  type Session,
} from '../models';
import { brainModeOf, cameraFor, resolvedOrder, type Persona, type ProviderName } from '../persona';
import { personaVoiceDetection } from '../providers/anam';
import {
  AmbiguousStartError,
  IncompleteListingError,
  type OwnedCall,
  type StartResult,
} from '../providers/base';
import { MIN_PROVIDER_SECONDS, PalStartCancelledError, TavusAdapter } from '../providers/tavus';
import type { CallCore } from './core';
import type { CallEndings } from './endings';
import { BudgetExceededError, mayCost, type CallLimits } from './limits';
import { refreshCleanup } from './stops';

interface StartOptions {
  /** Set for a failover: the provider the browser left. */
  fromProvider?: string;
  /** Aborts when nobody waits for the start any more. */
  signal?: AbortSignal;
}

/** Push-to-talk tuning for the providers of a call, ready for the browser to send. */
function pttConfig(persona: Persona): Record<string, unknown> {
  const tuning: Record<ProviderName, () => unknown> = {
    anam: () => personaVoiceDetection(persona),
    tavus: () => ({ participant_pause_sensitivity: 'high' }),
  };
  const order: readonly string[] = resolvedOrder(persona);
  return Object.fromEntries(
    Object.entries(tuning)
      .filter(([name]) => order.includes(name))
      .map(([name, config]) => [name, config()]),
  );
}

/** Keep only what the browser needs, and refuse credentials it could not use. */
function checkedCredentials(result: StartResult): Credentials {
  const filled = (...values: unknown[]): boolean =>
    values.every((value) => typeof value === 'string' && value !== '');
  if (result.type === 'anam' && filled(result.session_token))
    return { type: 'anam', session_token: result.session_token };
  if (
    result.type === 'tavus' &&
    filled(result.conversation_id, result.room_url, result.meeting_token)
  ) {
    const { conversation_id, room_url, meeting_token } = result;
    return { type: 'tavus', conversation_id, room_url, meeting_token };
  }
  throw new InvalidResponseError('The provider returned unusable credentials');
}

export class CallStarts {
  constructor(
    private readonly core: CallCore,
    private readonly limits: CallLimits,
    private readonly endings: CallEndings,
  ) {}

  /** Start the first provider of the order that works. */
  async startFirst(
    session: Session,
    order: readonly ProviderName[],
    token: string,
    signal?: AbortSignal,
  ): Promise<SessionGrant> {
    const details: Record<string, string>[] = [];
    for (const provider of order) {
      try {
        return await this.start(session, provider, token, signal ? { signal } : {});
      } catch (error) {
        if (error instanceof BudgetExceededError)
          throw new SessionStartError('budget_exceeded', 'The session limit was reached.', {
            httpStatus: 429,
          });
        if (error instanceof SessionStartError || error instanceof CancelledError) throw error;
        details.push({ provider, code: this.core.adapter(provider).classifyError(error) });
        this.core.logStartFailure(session, provider, error);
      }
    }
    throw new SessionStartError('providers_failed', 'No provider could start the session.', {
      details,
      httpStatus: 502,
    });
  }

  /** Start one provider for a session. The caller holds its lock. */
  async start(
    session: Session,
    provider: ProviderName,
    token: string,
    options: StartOptions = {},
  ): Promise<SessionGrant> {
    const { signal } = options;
    const adapter = this.core.adapter(provider);
    const runtime =
      adapter instanceof TavusAdapter && adapter.needsRuntimePal(session.persona) ? adapter : null;
    let seconds = session.persona.maxSessionSeconds;
    if (!runtime) {
      seconds = Math.min(this.core.secondsLeft(session), seconds);
      if (seconds < MIN_PROVIDER_SECONDS) throw new DeadlineReachedError();
    }
    if (signal?.aborted) throw new CancelledError();
    if (this.core.closing.signal.aborted)
      // Nobody would end this call any more.
      throw new SessionStartError('server_not_started', 'The server is stopping.', {
        httpStatus: 503,
      });
    // Greet only until one attempt was made: a failover continues the conversation, and a
    // repeated greeting would talk over the user.
    const isGreeting =
      session.persona.greeting !== null && !session.attempts.some(({ created }) => created);
    const persona: Persona = {
      ...session.persona,
      maxSessionSeconds: seconds,
      greeting: isGreeting ? session.persona.greeting : null,
    };
    const attempt = await this.limits.reserve(session, provider);
    this.core.log('info', 'provider.start.requested', session, { provider });
    let result: StartResult;
    try {
      const starting = signal ? { signal } : {};
      if (runtime)
        ({ credentials: result, seconds } = await runtime.startRuntime(session, persona, starting));
      else result = await abortable(adapter.start(session, persona, starting), signal);
    } catch (error) {
      return await this.startFailed(session, attempt, error, signal);
    }
    attempt.created = true;
    try {
      attempt.providerSessionId = result.conversation_id ?? null;
      const now = this.core.clock();
      const elapsedMs = runtime ? Math.max(0, secondsBetween(attempt.startedAt, now)) * 1000 : 0;
      attempt.startedAt = now;
      const grant = this.grant(session, provider, checkedCredentials(result), {
        seconds,
        isGreeting,
        startTimeoutMs: Math.max(1, persona.failover.startTimeoutMs - Math.trunc(elapsedMs)),
      });
      if (signal?.aborted) throw new CancelledError();
      session.provider = provider;
      session.grantedAttempt = session.attempts.length;
      session.reconnectUntil = null;
      session.networkBack = false;
      // The browser waits for this answer, so it is there: its heartbeats could not be recorded
      // while the session was locked for a slow start.
      session.lastHeartbeatAt = this.core.clock();
      if (options.fromProvider === undefined) session.status = 'active';
      else session.grants[options.fromProvider] = grant;
      await this.core.store.update(session);
      this.core.log('info', 'provider.start.ok', session);
      return new SessionGrant(grant, token);
    } catch (error) {
      if (options.fromProvider !== undefined)
        Reflect.deleteProperty(session.grants, options.fromProvider);
      if (provider === 'anam' && attempt.providerSessionId === null) {
        // Anam only made a token, and no browser got it: no call can exist.
        attempt.stopState = 'abandoned';
        attempt.endedAt = this.core.clock();
        await this.saveCleanup(session);
      } else await this.compensate(session, attempt, attempt.providerSessionId);
      if (error instanceof CancelledError) throw error;
      this.core.logFailure('session.grant_failed', error, { session_id: session.id });
      throw new SessionStartError('session_store_unavailable', 'The session could not be saved.', {
        httpStatus: 503,
      });
    }
  }

  private grant(
    session: Session,
    provider: ProviderName,
    credentials: Credentials,
    limits: { seconds: number; isGreeting: boolean; startTimeoutMs: number },
  ): AttemptGrant {
    const { persona, deadlineAt } = session;
    if (deadlineAt === null) throw new Error('The session has no deadline');
    const order = resolvedOrder(persona);
    const camera = cameraFor(persona, order);
    return {
      sessionId: session.id,
      persona: persona.name,
      provider,
      attempt: session.attempts.length,
      remaining: order.slice(order.indexOf(provider) + 1),
      credentials,
      clientConfig: {
        startTimeoutMs: limits.startTimeoutMs,
        mediaStallMs: persona.failover.mediaStallMs,
        inputMode: session.inputMode,
        cameraToProvider: camera !== 'off',
        camera,
        brainMode: brainModeOf(persona, provider),
        ptt: pttConfig(persona),
        greeting: limits.isGreeting,
      },
      maxSessionSeconds: limits.seconds,
      deadlineAt,
    };
  }

  /** Work out whether a failed start may have made a paid call, and always throw. */
  private async startFailed(
    session: Session,
    attempt: Attempt,
    error: unknown,
    signal: AbortSignal | undefined,
  ): Promise<never> {
    const { provider } = attempt;
    if (error instanceof AmbiguousStartError) {
      this.core.logStartFailure(session, provider, error.cause ?? error);
      await this.compensate(session, attempt, error.providerSessionId);
      if (mayCost(attempt.stopState))
        throw new SessionStartError(
          'providers_failed',
          'Provider startup could not be reconciled.',
          { httpStatus: 502 },
        );
      throw error;
    }
    if (error instanceof CancelledError || signal?.aborted) {
      attempt.endReason = 'start_cancelled';
      if (provider === 'anam' || error instanceof PalStartCancelledError) {
        // Anam only makes a token, and no browser got it; Tavus was not asked for a call yet.
        attempt.stopState = 'abandoned';
        attempt.endedAt = this.core.clock();
      } else await this.compensate(session, attempt, attempt.providerSessionId);
      this.core.log('info', 'provider.start.cancelled', session, { provider });
      refreshCleanup(session);
      await this.saveCleanup(session);
      throw error instanceof CancelledError ? error : new CancelledError();
    }
    // A definite answer: nothing was made, so nothing stays reserved.
    session.attempts.splice(session.attempts.indexOf(attempt), 1);
    await this.core.store.update(session);
    throw error;
  }

  /**
   * Stop a call that a failed start may have made. Without an id the provider is asked for an open
   * call with this attempt's marks. Until one is found and stopped the attempt stays `pending`: it
   * keeps its place in the budget, and the sweeper goes on looking.
   */
  private async compensate(session: Session, attempt: Attempt, id: string | null): Promise<void> {
    const { provider } = attempt;
    attempt.endReason ??= 'start_failed';
    attempt.stopState = 'pending';
    refreshCleanup(session);
    await this.saveCleanup(session);
    attempt.providerSessionId = id ?? (await this.findAttempt(session, attempt));
    if (attempt.providerSessionId === null)
      this.core.log('error', 'provider.start.unreconciled', session, { provider });
    else {
      attempt.created = true;
      this.core.log('warn', 'provider.start.compensated', session, { provider });
      await this.endings.stops.stop(session, attempt, 'start_failed');
    }
    refreshCleanup(session);
    await this.saveCleanup(session);
  }

  private async findAttempt(session: Session, attempt: Attempt): Promise<string | null> {
    const { provider } = attempt;
    let listed: OwnedCall[] = [];
    try {
      listed = await withTimeout(
        this.core.adapter(provider).listActive(),
        this.core.timings.cleanupDeadlineMs,
      );
    } catch (error) {
      this.core.log('error', 'provider.start.unreconciled', session, {
        provider,
        error_class: errorClass(error),
      });
      if (error instanceof IncompleteListingError) listed = error.items;
    }
    const found = listed.find(
      (call) => call.sessionId === session.id && call.attemptKey === attempt.key,
    );
    return found?.providerSessionId ?? null;
  }

  private async saveCleanup(session: Session): Promise<void> {
    try {
      await this.core.store.update(session);
    } catch (error) {
      this.core.logFailure('session.start_cleanup_save_failed', error, { session_id: session.id });
    }
  }

  /**
   * End a session whose start failed. The original error matters more than one from the store, so
   * this never throws. With `notify` the application hears that the call ended.
   */
  async endFailedStart(session: Session, options: { notify?: boolean } = {}): Promise<void> {
    try {
      if (options.notify) await this.endings.end(session, 'start_failed', { settle: false });
      else await this.endings.markEnded(session, 'start_failed');
    } catch (error) {
      this.core.logFailure('session.start_cleanup_save_failed', error, { session_id: session.id });
    }
  }
}
