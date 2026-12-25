/** What the browser reports every few seconds, and what the server makes of it. */
import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors';
import { dispatchTranscript } from '../generation';
import {
  secondsBetween,
  sessionEvent,
  transcriptTurn,
  type PendingLine,
  type Session,
} from '../models';
import { callOver, type CallCore } from './core';
import type { CallEndings } from './endings';

/** Heartbeat interval while the application may want the avatar to say something soon. */
const QUICK_HEARTBEAT_SECONDS = 2;
const HEARTBEAT_SECONDS = 10;
/** Longest text the avatar can be made to say at once: about a minute, and one Tavus message. */
const MAX_LINE_CHARS = 1000;
/** Lines from `say` that may wait for the browser at a time. */
const MAX_LINES = 8;
/** Lines a browser may add to its call: the LLM reads every one of them in every turn. */
const MAX_BROWSER_LINES = 50;

/** Body of a heartbeat. Browsers before 0.4.5 send none. */
export interface Heartbeat {
  canRejoin: boolean;
  /** Attempt playing now. */
  liveAttempt: number | null;
  /** Somebody is speaking right now. */
  speaking: boolean;
  /** The page waits for a tap to play sound. */
  blocked: boolean;
  /** How long nobody has spoken. */
  quietSeconds: number | null;
}

/** What the browser had the avatar say. */
export interface SaidLine {
  id: string;
  text: string | null;
  ok: boolean;
}

/** The text as the avatar will say it; throws for an empty or too long one. */
export function spokenLine(text: string): string {
  const line = text.split(/\s+/).filter(Boolean).join(' ');
  if (!line) throw new RangeError('say needs some text');
  if (line.length > MAX_LINE_CHARS)
    throw new RangeError(`say takes at most ${MAX_LINE_CHARS} characters`);
  return line;
}

/** Seconds until the warning about the time limit is over; `null` while it is not due. */
export function endingSoon(core: CallCore, session: Session): number | null {
  const warning = session.persona.endingSoonSeconds;
  const left = core.secondsLeft(session);
  return warning !== null && left > 0 && left <= warning ? left : null;
}

export class Heartbeats {
  constructor(
    private readonly core: CallCore,
    private readonly endings: CallEndings,
  ) {}

  /** Record a heartbeat and answer it. Throws `410` when the call is over. */
  async beat(sessionId: string, beat: Heartbeat | null): Promise<Record<string, unknown>> {
    return this.core.hold(sessionId, async () => {
      // Read under the lock: a heartbeat that had to wait never revives an ended session.
      const session = await this.core.live(sessionId);
      const now = this.core.clock();
      const canRejoin = beat?.canRejoin ?? false;
      session.canRejoin = canRejoin;
      if (canRejoin && session.deadlineAt !== null && now >= session.deadlineAt)
        return this.endCall(session, 'deadline');
      const answer: Record<string, unknown> = { ok: true };
      const ending = endingSoon(this.core, session);
      const isNewEnding = ending !== null && !session.endingSoonReported;
      if (ending !== null) {
        answer.ending_soon = { ends_in_seconds: ending };
        session.endingSoonReported = true;
      }
      const reportEnding = (): void => {
        if (isNewEnding)
          this.core.notify(sessionId, sessionEvent('ending_soon', { endsInSeconds: ending }));
      };
      if (session.reconnectUntil !== null) {
        if (now >= session.reconnectUntil || !canRejoin)
          return this.endCall(session, 'heartbeat_lost');
        const isBack = !session.networkBack;
        session.networkBack = true;
        session.lastHeartbeatAt = now;
        await this.core.store.update(session);
        if (isBack) this.core.notify(sessionId, sessionEvent('network_back'));
        reportEnding();
        return { ...answer, rejoin: true };
      }
      session.lastHeartbeatAt = now;
      const isLive =
        beat?.liveAttempt === session.attempts.length &&
        session.attempts.at(-1)?.stopState === 'none';
      if (isLive && !beat.blocked) await this.recordLive(session, now);
      if (canRejoin) answer.rejoin = false;
      const quiet = beat?.quietSeconds ?? null;
      this.noteBrowserAge(session, quiet !== null);
      // A new browser's silence counts only for the attempt that is playing.
      let left = quiet !== null && (!canRejoin || isLive) ? this.idleLeft(session, quiet) : null;
      if (left !== null && left <= 0 && beat?.speaking) left = QUICK_HEARTBEAT_SECONDS; // never cut somebody off in mid-sentence
      await this.core.store.update(session);
      reportEnding();
      if (left !== null && left <= 0) {
        await this.endings.end(session, 'idle_timeout', { settle: false });
        // The provider is stopped in the background: the browser must not wait for it.
        this.core.background(this.endings.endById(sessionId));
        throw callOver(session);
      }
      if (quiet !== null) Object.assign(answer, this.idleAnswer(session, left));
      const warning = session.persona.endingSoonSeconds;
      const secondsLeft = this.core.secondsLeft(session);
      if (warning !== null && secondsLeft > warning)
        // Come back in time for the warning.
        answer.next_seconds = Math.min(
          'next_seconds' in answer ? QUICK_HEARTBEAT_SECONDS : HEARTBEAT_SECONDS,
          secondsLeft - warning,
        );
      return answer;
    });
  }

  private async endCall(session: Session, reason: string): Promise<never> {
    await this.endings.end(session, reason);
    throw callOver(session);
  }

  private async recordLive(session: Session, now: Date): Promise<void> {
    const isFirst = !session.liveReported;
    if (session.liveSince === null) {
      session.liveSince = now;
      session.liveReported = true;
    }
    if (!isFirst) return;
    await this.core.store.update(session);
    this.core.notify(session.id, sessionEvent('live', { provider: session.provider }));
  }

  private noteBrowserAge(session: Session, reportsSilence: boolean): void {
    const { oldBrowsers } = this.core.state;
    if (reportsSilence) oldBrowsers.delete(session.id);
    else {
      if (session.persona.idle && !oldBrowsers.has(session.id))
        this.core.log('warn', 'idle.browser_too_old', session);
      oldBrowsers.add(session.id);
    }
  }

  /**
   * Update the idle state; return the silence left before the call ends, or `null` when it is not
   * idle. `Infinity` means idle without an end.
   *
   * The browser knows who speaks, so it reports how long the call has been quiet. The server
   * decides, and only with such a report in its hands: between two reports somebody may have begun
   * to speak.
   */
  private idleLeft(session: Session, reported: number): number | null {
    const { idle } = session.persona;
    if (!idle) return null;
    const now = this.core.clock();
    const quiet = Math.min(reported, secondsBetween(session.createdAt, now));
    if (session.idleAt !== null && quiet < session.idleQuietSeconds) {
      session.idleAt = null;
      session.lines = session.lines.filter((line) => !line.whileIdle);
      this.core.notify(session.id, sessionEvent('active'));
    }
    // A reply that is still being written is not silence, though nobody can hear it yet.
    const isAnswering = this.core.state.runs.answering(session.id);
    if (session.idleAt === null) {
      if (quiet < idle.afterSeconds || isAnswering) return null;
      session.idleAt = now;
      session.idleQuietSeconds = quiet;
      const left = this.idleTime(session, idle.endAfterSeconds, 0);
      this.core.log('info', 'session.idle', session);
      this.core.notify(session.id, sessionEvent('idle', { endsInSeconds: finite(left) }));
      return left;
    }
    // Both have to pass: silence as the browser counts it, and time on this server's clock.
    const silent = Math.min(quiet - session.idleQuietSeconds, secondsBetween(session.idleAt, now));
    const left = this.idleTime(session, idle.endAfterSeconds, silent);
    return isAnswering ? Math.max(left, QUICK_HEARTBEAT_SECONDS) : left;
  }

  private idleTime(session: Session, endAfter: number | null, silent: number): number {
    if (endAfter === null) return Infinity;
    return Math.max(0, Math.min(endAfter - silent, this.core.secondsLeft(session)));
  }

  private idleAnswer(session: Session, left: number | null): Record<string, unknown> {
    // The application has the avatar speak in this call, or probably will now: ask sooner.
    const isQuick =
      left !== null ||
      session.lines.length > 0 ||
      session.history.some((turn) => turn.saidBy === 'server');
    return {
      ...(left === null ? {} : { idle: { ends_in_seconds: finite(left) } }),
      ...(session.lines.length ? { say: session.lines.map(({ id, text }) => ({ id, text })) } : {}),
      ...(isQuick ? { next_seconds: QUICK_HEARTBEAT_SECONDS } : {}),
    };
  }

  /** Queue words for the avatar; false when they will not be said. */
  async say(sessionId: string, text: string): Promise<boolean> {
    const { state, store } = this.core;
    return this.core.hold(sessionId, async () => {
      const session = await store.get(sessionId);
      if (!session || session.status === 'ended' || state.unreportedEnds.has(sessionId))
        return false;
      if (state.oldBrowsers.has(sessionId) || session.lines.length >= MAX_LINES) {
        this.core.log('warn', 'say.refused', session);
        return false;
      }
      const id = randomUUID().replaceAll('-', '');
      session.lines.push({ id, text, whileIdle: session.idleAt !== null });
      await store.update(session);
      return true;
    });
  }

  /**
   * Record what the browser had the avatar say. For a line of `say` the stored words count,
   * whatever the browser sends. Words of its own are untrusted.
   */
  async said(sessionId: string, said: SaidLine): Promise<void> {
    await this.core.hold(sessionId, async () => {
      const session = await this.core.live(sessionId);
      const line = session.lines.find(({ id }) => id === said.id);
      if (line) {
        if (said.ok) await this.record(session, said.id, line.text, 'server');
        else this.core.log('warn', 'say.failed', session);
        await this.forgetLine(session, line);
      } else if (said.text !== null && said.ok) {
        const text = browserLine(said.text);
        const own = session.history.filter((turn) => turn.saidBy === 'browser').length;
        if (own >= MAX_BROWSER_LINES) throw new HttpError(429, { error: 'say_limit_reached' });
        await this.record(session, said.id, text, 'browser');
      }
    });
  }

  /** Done last: until then the browser is asked again, and answers again. */
  private async forgetLine(session: Session, line: PendingLine): Promise<void> {
    session.lines = session.lines.filter((other) => other !== line);
    await this.core.store.update(session);
  }

  /** Store words the avatar said for the application, once however often it is reported. */
  private async record(
    session: Session,
    lineId: string,
    text: string,
    saidBy: 'server' | 'browser',
  ): Promise<void> {
    const deliveryId = `say:${lineId}`;
    if (session.history.some((turn) => turn.deliveryId === deliveryId)) return;
    const turn = transcriptTurn({
      role: 'assistant',
      text,
      provider: session.provider,
      source: saidBy === 'server' ? 'brain' : 'client',
      saidBy,
      deliveryId,
    });
    await this.core.store.appendTurn(session.id, turn);
    dispatchTranscript(this.core.hooks, this.core.onTranscript, session.id, turn);
  }
}

function finite(seconds: number): number | null {
  return Number.isFinite(seconds) ? seconds : null;
}

function browserLine(text: string): string {
  try {
    return spokenLine(text);
  } catch {
    throw new HttpError(422, { error: 'invalid_line' });
  }
}
