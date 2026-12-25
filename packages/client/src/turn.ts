import { PersonaError } from './errors';
import type { Logger } from './logger';
import type { Clock } from './timers';
import type { TranscriptEvent } from './transcript';

/** Input mode of a session. */
export type InputMode = 'hands_free' | 'push_to_talk';
/**
 * Phase of one push-to-talk turn (one hold): `listening` while held, `settling` after release,
 * `accepted` once the server accepted the commit (2xx), `committed` once the provider took the
 * message (a reply is being generated), `empty` (nothing heard), `discarded` (hold cancelled,
 * nothing sent) or `failed`.
 */
export type TurnState =
  'listening' | 'settling' | 'accepted' | 'committed' | 'empty' | 'discarded' | 'failed';
/** Durations of one committed turn, in milliseconds. Never contains text. */
export interface TurnTiming {
  /** From the release of the hold to the server accepting the commit. */
  release_to_commit_ms: number;
  /** Round trip of the `/turn` commit request (0 when no commit was needed). */
  commit_rtt_ms: number;
}
/** Progress of one push-to-talk turn, for live captions and status. */
export interface TurnEvent {
  state: TurnState;
  /** Client-generated id of the hold, `[A-Za-z0-9_-]{1,64}`. */
  turn_id: string;
  /** Text heard so far (listening/settling) or the committed text. Absent when empty. */
  text?: string;
  /** Present on `committed`: how long the commit took. */
  timing?: TurnTiming;
}
/** Body of `POST /sessions/{sid}/turn`. */
export type TurnRequest =
  | { action: 'mode'; mode: InputMode }
  | { action: 'commit'; turn_id: string; text_sha256: string }
  | { action: 'cancel'; turn_id: string }
  | { action: 'hold'; turn_id: string; seq: number };
/** Collaborators of the turn controller; injected so tests need no network or real timers. */
export interface TurnDeps {
  clock: Clock;
  logger: Logger;
  /** Called when a new hold begins, before any of its speech can reach the provider. */
  holdStarted?(turnId: string): void;
  /** Send a turn request to the SDK server; resolves with the input mode the server applied. */
  post(body: TurnRequest, signal: AbortSignal): Promise<unknown>;
  /** Hand the committed text to the active provider as one user message. */
  deliver(text: string): Promise<void> | void;
  /** Reserve transcript ordering and return the action that records a successful send. */
  record(text: string, turnId: string): (() => void) | undefined;
  emitTurn(event: TurnEvent): void;
  emitError(error: PersonaError): void;
  /** True while a provider is live and can take a user message now. */
  isReady?: () => boolean;
  /** Changes when an attempt is replaced while a turn is being committed. */
  attempt?: () => number;
  /** Pause an unsent turn when the request could not reach the server. */
  waitForNetwork?: (cause: unknown) => boolean;
  /** True when the active provider echoes delivered text back as a user transcript. */
  echoes?: () => boolean;
  /** The confirmed mode or the transition state changed: re-apply the mic mute state. */
  modeChanged?: () => void;
  /** A turn reached the provider (its reply may follow); `releasedAt` is the clock time of release. */
  delivered?: (turnId: string, releasedAt: number) => void;
  /**
   * Check that the text can be sent to the provider as one message; throws (e.g.
   * `turn_too_long`) before anything is committed or recorded.
   */
  validate?: (text: string) => void;
  hash?: (text: string) => Promise<string>;
  newId?: () => string;
}

/** Quiet time after the last transcript piece before a released turn is committed. */
const QUIET_MS = 300;
/** Longest wait after release for trailing transcript pieces. */
const SETTLE_CAP_MS = 800;
/**
 * Longest wait after release while the provider still hears speech it has not transcribed, or
 * has sent nothing yet: a single word said just before release is transcribed that late.
 */
const SPEECH_CAP_MS = 2000;
/** Upper bound for each `/turn` request. */
const REQUEST_TIMEOUT_MS = 2000;
/** How long a provider echo of a delivered message is recognised. */
const ECHO_WINDOW_MS = 8000;
/** Backoff for transient mode failures (network, 5xx, 429). */
const MODE_RETRY_MS = [500, 1000, 2000];
/** Remembered transcript ids (echoes, pieces of finished turns); bounded. */
const ID_LIMIT = 200;

/**
 * Characters treated as whitespace by the canonical form: the union of what JavaScript and
 * Python call whitespace, listed explicitly so browser and server split on the same set.
 */
// Control characters U+001C-U+001F are whitespace to Python's str.split: listed on purpose.
const TURN_SPACE =
  // eslint-disable-next-line no-control-regex
  /[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/;
/**
 * Canonical turn text, as the server hashes it: NFC, whitespace runs collapsed to one space,
 * trimmed (`contracts/ptt-canonical.json` holds the shared fixtures).
 */
export function normalizeTurnText(text: string): string {
  return text.normalize('NFC').split(TURN_SPACE).filter(Boolean).join(' ');
}
/** Lowercase hex SHA-256 of the UTF-8 text (Web Crypto; needs a secure context). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
/** Random id of a turn or line, 24 lowercase hex characters. */
export function randomId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
function isTransient(cause: unknown): boolean {
  const status = cause instanceof PersonaError ? cause.status : undefined;
  return status === undefined || status >= 500 || status === 429;
}
function remember(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > ID_LIMIT) set.delete(set.values().next().value ?? '');
}

interface Piece {
  text: string;
  final: boolean;
  /** Provider sequence of the latest event of this piece (when the provider numbers events). */
  seq?: number;
  /** Lowest provider sequence seen for this piece: its position in the turn. */
  firstSeq?: number;
  /** First-seen order, for pieces without a sequence and ties. */
  order: number;
}
interface Turn {
  id: string;
  pieces: Map<string, Piece>;
  /** Finished turns carried into this hold (restored if this hold is discarded). */
  carried: Pending[];
  phase: 'holding' | 'settling';
  /** Clock time of the release (set by release, or when the turn is finished otherwise). */
  releasedAt?: number;
  /** The provider heard speech that has no final transcript yet. */
  speechOpen: boolean;
  quiet?: ReturnType<typeof setTimeout>;
  cap?: ReturnType<typeof setTimeout>;
}
/** A finished turn waiting for delivery (kept while no provider is live or a hold is on). */
interface Pending {
  id: string;
  text: string;
  pieces: Map<string, Piece>;
  releasedAt: number;
}

/**
 * Push-to-talk turn buffer. Collects the provider's user transcript while the talk key is
 * held and, once released, commits it (server hash first, then the provider user message)
 * and keeps hold fragments and provider echoes out of the session transcript.
 *
 * Ordering: mode changes, commits and deliveries run one at a time in one chain, so the
 * server never sees a mode change overtake a commit. A finished turn is committed only right
 * before it is delivered to a live provider, and never while a newer hold is on: a turn not
 * yet delivered when the user presses again is carried into the new hold instead.
 */
export class TurnController {
  private mode: InputMode;
  /** The mode the server last acknowledged. */
  private serverMode: InputMode;
  private transitioning = false;
  private turn?: Turn;
  private disposed = false;
  private ops: Promise<void> = Promise.resolve();
  private pumping = false;
  private readonly queue: Pending[] = [];
  private readonly inFlight = new Set<AbortController>();
  private readonly recent: Array<{ text: string; at: number }> = [];
  private readonly echoIds = new Set<string>();
  /** Transcript ids of pieces that belong to turns already finished. */
  private readonly retired = new Set<string>();
  private modeVersion = 0;
  /** Bumped by reset(): a delivery started before it is dropped, never sent. */
  private resets = 0;
  private pieceOrder = 0;
  private modeRetry?: ReturnType<typeof setTimeout>;
  private readonly hash: (text: string) => Promise<string>;
  private readonly newId: () => string;
  /** Holds begun so far. */
  private holds = 0;
  constructor(
    private readonly deps: TurnDeps,
    mode: InputMode,
    serverMode = mode,
  ) {
    this.mode = mode;
    this.serverMode = serverMode;
    this.transitioning = mode !== serverMode;
    this.hash = deps.hash ?? sha256Hex;
    this.newId = deps.newId ?? randomId;
  }
  /** Initialize the turn gate from the active grant. */
  applyGrantMode(mode: InputMode): void {
    ++this.modeVersion;
    if (this.modeRetry !== undefined) this.deps.clock.clearTimeout(this.modeRetry);
    this.modeRetry = undefined;
    this.serverMode = mode;
    this.transitioning = this.mode !== mode;
  }
  /** True while a mode change is not yet confirmed by the server (the mic stays muted). */
  isTransitioning(): boolean {
    return this.transitioning;
  }
  /** True when a hold may start: push to talk is selected and confirmed by the server. */
  canHold(): boolean {
    return (
      !this.disposed &&
      this.mode === 'push_to_talk' &&
      this.serverMode === 'push_to_talk' &&
      !this.transitioning
    );
  }
  /**
   * Change the input mode. An active hold is finished first; the change is sent after any
   * commit already queued, and the mic stays muted until the server confirms it.
   * With `sync` false (a provider-hosted brain, which has no server turn gate) the mode only
   * applies locally; the next `syncMode()` tells the server before an SDK-brain attempt.
   */
  setMode(mode: InputMode, sync = true): Promise<void> {
    if (this.disposed || mode === this.mode) return Promise.resolve();
    this.mode = mode;
    if (!sync) {
      // Results of an earlier mode request no longer describe the wanted mode.
      ++this.modeVersion;
      if (this.modeRetry) this.deps.clock.clearTimeout(this.modeRetry);
      this.modeRetry = undefined;
      this.transitioning = mode !== this.serverMode;
      return Promise.resolve();
    }
    this.transitioning = true;
    this.deps.modeChanged?.();
    if (this.turn) this.finish(this.turn);
    return this.syncMode(true);
  }
  /** Tell the server the current input mode (after connect and after every failover). */
  syncMode(finishOldHold = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const version = ++this.modeVersion;
    if (this.modeRetry) this.deps.clock.clearTimeout(this.modeRetry);
    this.modeRetry = undefined;
    const mode = this.mode;
    return this.chain(async () => {
      if (finishOldHold && this.serverMode === 'push_to_talk' && this.queue.length) {
        // Startup will sync again when it can finish the old hold on a live adapter.
        if (!(this.deps.isReady?.() ?? true)) return;
        await this.deliverQueued(true);
      }
      await this.sendMode(mode, version, 0);
    });
  }
  private async sendMode(mode: InputMode, version: number, attempt: number): Promise<void> {
    if (this.disposed || version !== this.modeVersion) return;
    try {
      const applied = await this.request({ action: 'mode', mode });
      if (applied !== undefined && applied !== mode)
        throw new PersonaError('turn_mode_mismatch', `Server applied ${applied}`);
    } catch (cause) {
      if (this.isDisposed() || version !== this.modeVersion) return;
      this.deps.logger.warn('turn.mode_failed', {
        mode,
        attempt,
        status: cause instanceof PersonaError ? (cause.status ?? null) : null,
      });
      if (attempt === 0)
        this.deps.emitError(
          new PersonaError('turn_mode_failed', 'Could not set the input mode', undefined, cause),
        );
      const delay = MODE_RETRY_MS[attempt];
      if (delay !== undefined && isTransient(cause))
        // syncMode() and dispose() clear this timer, so it only fires for the current mode.
        this.modeRetry = this.deps.clock.setTimeout(() => {
          this.modeRetry = undefined;
          void this.chain(() => this.sendMode(mode, version, attempt + 1));
        }, delay);
      return;
    }
    if (this.isDisposed() || version !== this.modeVersion) return;
    this.serverMode = mode;
    if (this.transitioning) {
      this.transitioning = false;
      this.deps.modeChanged?.();
    }
    this.resume();
  }
  /**
   * Start a hold; returns false when holds are not possible yet (mode not confirmed).
   * A turn still settling is finished first, and a finished turn not yet delivered is
   * carried into this hold, so nothing said is lost and nothing answers mid-hold.
   */
  press(): boolean {
    if (!this.canHold()) return false;
    if (this.turn?.phase === 'holding') return true;
    if (this.turn) this.finish(this.turn);
    const turn: Turn = {
      id: this.newId(),
      pieces: new Map(),
      carried: [],
      phase: 'holding',
      speechOpen: false,
    };
    for (const pending of this.queue.splice(0)) this.carry(turn, pending);
    this.turn = turn;
    this.holds++;
    this.deps.holdStarted?.(turn.id);
    this.deps.emitTurn({ state: 'listening', turn_id: turn.id, text: this.text(turn) });
    return true;
  }
  /** End a hold and wait briefly for the provider's trailing transcript. */
  release(): void {
    const turn = this.turn;
    if (this.disposed || turn?.phase !== 'holding') return;
    turn.phase = 'settling';
    turn.releasedAt = this.deps.clock.now();
    this.deps.emitTurn({ state: 'settling', turn_id: turn.id, text: this.text(turn) });
    if (this.complete(turn)) {
      this.finish(turn);
      return;
    }
    turn.cap = this.deps.clock.setTimeout(
      () => {
        this.finish(turn);
      },
      turn.speechOpen || !turn.pieces.size ? SPEECH_CAP_MS : SETTLE_CAP_MS,
    );
    this.restartQuiet(turn);
  }
  /**
   * Cancel the current hold (held or still settling): its buffer is dropped, nothing is
   * committed or sent, and `turn {state:"discarded"}` is emitted. Finished turns that were
   * carried into it go back to the delivery queue. Returns false when there is no hold.
   */
  discard(): boolean {
    const turn = this.turn;
    if (this.disposed || !turn) return false;
    this.clearTimers(turn);
    this.turn = undefined;
    // Late pieces of the cancelled hold (or of the turns it carried) never join a newer one.
    for (const id of turn.pieces.keys()) remember(this.retired, id);
    this.queue.push(...turn.carried);
    this.deps.emitTurn({ state: 'discarded', turn_id: turn.id });
    this.resume();
    return true;
  }
  /**
   * The provider detected the user starting or stopping speech. Advisory only: the hold
   * (press/release) owns the turn boundary; speech start just delays a released commit.
   */
  handleSpeech(speaking: boolean): void {
    if (this.disposed || !speaking || this.turn?.phase !== 'holding') return;
    // Newer speech has begun: earlier finals no longer mean the hold is complete.
    this.turn.speechOpen = true;
  }
  /** The speech that began was only noise: it will not get a transcript. */
  handleNoise(): void {
    const turn = this.turn;
    if (this.disposed || !turn) return;
    turn.speechOpen = false;
    // A hold without any text goes on waiting: a word can still follow the noise.
    if (turn.phase === 'settling' && this.complete(turn)) this.finish(turn);
  }
  /** A provider became live (or the hold ended): deliver turns that were waiting. */
  resume(): void {
    if (this.disposed || this.pumping || !this.queue.length) return;
    this.pumping = true;
    void this.chain(async () => {
      try {
        await this.deliverQueued();
      } finally {
        this.pumping = false;
      }
    });
  }
  /**
   * Route one provider transcript event. Returns true when the event is consumed here and
   * must not enter the session transcript (hold fragments, provider echoes, and any user
   * fragment in push-to-talk mode, whose only user entries are committed turns).
   */
  handleTranscript(event: TranscriptEvent): boolean {
    if (this.disposed || event.role !== 'user') return false;
    if (this.echoIds.has(event.id)) return true;
    const turn = this.turn;
    if (!turn || turn.phase === 'settling' || this.mode !== 'push_to_talk') {
      // Outside a hold only: during a hold the same words are a new turn, never an echo.
      if (this.isEcho(event)) return true;
    }
    if (this.mode !== 'push_to_talk') return false;
    // Late pieces of a finished turn never join a newer one.
    if (!turn || this.retired.has(event.id)) return true;
    const previous = turn.pieces.get(event.id);
    if (previous?.final && !event.final) return true;
    // Providers may deliver events out of order: an older event never replaces a newer one.
    if (previous?.seq !== undefined && event.seq !== undefined && event.seq < previous.seq)
      return true;
    turn.pieces.set(event.id, {
      text: event.text,
      final: event.final,
      seq: event.seq ?? previous?.seq,
      firstSeq:
        previous?.firstSeq === undefined
          ? event.seq
          : event.seq === undefined
            ? previous.firstSeq
            : Math.min(previous.firstSeq, event.seq),
      order: previous?.order ?? this.pieceOrder++,
    });
    if (event.final) turn.speechOpen = false;
    const text = this.text(turn);
    if (turn.phase === 'holding') {
      this.deps.emitTurn({ state: 'listening', turn_id: turn.id, text });
      return true;
    }
    this.deps.emitTurn({ state: 'settling', turn_id: turn.id, text });
    if (this.complete(turn)) this.finish(turn);
    else this.restartQuiet(turn);
    return true;
  }
  /**
   * The brain changed between attempts: drop the current hold and every finished turn not
   * yet delivered (each emits `discarded`), so words buffered for one brain are never sent
   * to another. Returns the ids of the dropped turns.
   */
  reset(): string[] {
    if (this.disposed) return [];
    ++this.resets;
    const dropped: string[] = [];
    const turn = this.turn;
    if (turn) {
      this.clearTimers(turn);
      this.turn = undefined;
      for (const id of turn.pieces.keys()) remember(this.retired, id);
      dropped.push(...turn.carried.map((item) => item.id), turn.id);
    }
    for (const pending of this.queue.splice(0)) {
      for (const id of pending.pieces.keys()) remember(this.retired, id);
      dropped.push(pending.id);
    }
    for (const id of dropped) this.deps.emitTurn({ state: 'discarded', turn_id: id });
    return dropped;
  }
  /** Cancel every pending wait, retry and commit; later calls do nothing. */
  dispose(): void {
    this.disposed = true;
    if (this.turn) this.clearTimers(this.turn);
    this.turn = undefined;
    this.queue.length = 0;
    if (this.modeRetry) this.deps.clock.clearTimeout(this.modeRetry);
    this.modeRetry = undefined;
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
  }
  /** Echo of a text this session delivered (only providers that echo; final events only). */
  private isEcho(event: TranscriptEvent): boolean {
    if (!event.final) return false;
    const now = this.deps.clock.now();
    while (this.recent[0] && now - this.recent[0].at > ECHO_WINDOW_MS) this.recent.shift();
    const text = normalizeTurnText(event.text);
    const index = this.recent.findIndex((item) => item.text === text);
    if (index < 0) return false;
    // Single use: the same words later are a new turn, not an echo.
    this.recent.splice(index, 1);
    remember(this.echoIds, event.id);
    return true;
  }
  /**
   * The turn's text: pieces in provider order (sequence when the provider numbers events,
   * unsequenced pieces after them), then first-seen order.
   */
  private text(turn: Turn): string {
    const pieces = [...turn.pieces.values()].sort(
      (a, b) =>
        (a.firstSeq ?? Number.MAX_SAFE_INTEGER) - (b.firstSeq ?? Number.MAX_SAFE_INTEGER) ||
        a.order - b.order,
    );
    return normalizeTurnText(pieces.map((piece) => piece.text).join(' '));
  }
  private complete(turn: Turn): boolean {
    return (
      !turn.speechOpen &&
      turn.pieces.size > 0 &&
      [...turn.pieces.values()].every((piece) => piece.final)
    );
  }
  private restartQuiet(turn: Turn): void {
    if (turn.quiet) this.deps.clock.clearTimeout(turn.quiet);
    turn.quiet = this.deps.clock.setTimeout(() => {
      // Speech the provider has not transcribed yet: wait for it (the cap still bounds it).
      if (!turn.speechOpen && turn.pieces.size) this.finish(turn);
    }, QUIET_MS);
  }
  private clearTimers(turn: Turn): void {
    if (turn.quiet) this.deps.clock.clearTimeout(turn.quiet);
    if (turn.cap) this.deps.clock.clearTimeout(turn.cap);
    turn.quiet = undefined;
    turn.cap = undefined;
  }
  /** Put an undelivered turn's pieces in front of a newer hold. */
  private carry(turn: Turn, pending: Pending): void {
    const merged = new Map(pending.pieces);
    for (const [id, piece] of turn.pieces) merged.set(id, piece);
    turn.pieces = merged;
    turn.carried.push(pending);
    for (const id of pending.pieces.keys()) this.retired.delete(id);
  }
  /** Close the turn with what was heard and queue it for delivery. */
  private finish(turn: Turn): void {
    this.clearTimers(turn);
    if (this.turn === turn) this.turn = undefined;
    for (const id of turn.pieces.keys()) remember(this.retired, id);
    const text = this.text(turn);
    if (!text) {
      this.deps.emitTurn({ state: 'empty', turn_id: turn.id });
      return;
    }
    this.queue.push({
      id: turn.id,
      text,
      pieces: turn.pieces,
      releasedAt: turn.releasedAt ?? this.deps.clock.now(),
    });
    this.resume();
  }
  /** Run work after everything queued before it; a crash never stalls later work. */
  private chain(work: () => Promise<void>): Promise<void> {
    const next = this.ops.then(work).catch((cause: unknown) => {
      this.deps.logger.error('turn.op_crashed', {
        error_class: cause instanceof Error ? cause.name : 'unknown',
      });
    });
    this.ops = next;
    return next;
  }
  private ready(finishOldHold: boolean): boolean {
    return (
      !this.disposed &&
      (!this.transitioning || finishOldHold) &&
      !this.turn &&
      (this.deps.isReady?.() ?? true)
    );
  }
  /** Deliver queued turns in order while a provider is live and no hold is on. */
  private async deliverQueued(finishOldHold = false): Promise<void> {
    while (this.queue.length && this.ready(finishOldHold)) {
      const item = this.queue.shift();
      if (item) await this.deliverOne(item);
    }
  }
  private async deliverOne(item: Pending): Promise<void> {
    // In push to talk the server admits the provider's brain call only for a commit. It is
    // made right before delivery, so it never waits behind a failover and never expires.
    const commit = this.serverMode === 'push_to_talk';
    const resets = this.resets;
    const holds = this.holds;
    const attempt = this.deps.attempt?.();
    try {
      // Before anything is committed or recorded: a turn the provider cannot take as one
      // message is refused whole, never split into several responses.
      this.deps.validate?.(item.text);
    } catch (cause) {
      const code = cause instanceof PersonaError ? cause.code : 'turn_too_long';
      this.fail(item, code, 'The turn cannot be sent to the avatar', cause);
      return;
    }
    let commitRtt = 0;
    if (commit) {
      let requested = false;
      try {
        const sha = await this.hash(item.text);
        const sent = this.deps.clock.now();
        if (this.isDisposed()) return;
        requested = true;
        const applied = await this.request({
          action: 'commit',
          turn_id: item.id,
          text_sha256: sha,
        });
        commitRtt = this.deps.clock.now() - sent;
        if (applied !== undefined && applied !== 'push_to_talk')
          throw new PersonaError('turn_mode_mismatch', `Server applied ${applied}`);
      } catch (cause) {
        if (requested && !this.isDisposed()) this.withdraw(item.id);
        if (
          resets === this.resets &&
          (attempt !== this.deps.attempt?.() || this.deps.waitForNetwork?.(cause))
        ) {
          const retry = requested ? { ...item, id: this.newId() } : item;
          if (this.turn) this.carry(this.turn, retry);
          else this.queue.unshift(retry);
          return;
        }
        this.fail(item, 'turn_commit_failed', 'Could not commit the turn', cause);
        return;
      }
      if (this.isDisposed()) return;
      this.deps.emitTurn({ state: 'accepted', turn_id: item.id, text: item.text });
    }
    const timing: TurnTiming = {
      release_to_commit_ms: Math.max(0, this.deps.clock.now() - item.releasedAt),
      commit_rtt_ms: commitRtt,
    };
    if (this.isDisposed()) return;
    if (resets !== this.resets) {
      // The brain changed while committing: this turn is dropped (see reset()).
      if (commit) this.withdraw(item.id);
      this.deps.emitTurn({ state: 'discarded', turn_id: item.id });
      return;
    }
    const hold = this.turn;
    // Also when that hold was cancelled again: the server no longer answers the older turn, so
    // it has to be committed anew.
    const overtaken = commit && holds !== this.holds;
    if (
      hold ||
      overtaken ||
      attempt !== this.deps.attempt?.() ||
      !(this.deps.isReady?.() ?? true)
    ) {
      // A new hold began, or the provider went away, while committing: do not send now.
      if (commit) this.withdraw(item.id);
      if (hold) this.carry(hold, item);
      else this.queue.unshift(commit ? { ...item, id: this.newId() } : item);
      return;
    }
    const record = this.deps.record(item.text, item.id);
    const echo = { text: item.text, at: this.deps.clock.now() };
    if (this.deps.echoes?.() ?? true) this.recent.push(echo);
    try {
      await this.deps.deliver(item.text);
    } catch (cause) {
      if (commit) this.withdraw(item.id);
      const echoIndex = this.recent.indexOf(echo);
      if (echoIndex !== -1) this.recent.splice(echoIndex, 1);
      this.fail(item, 'turn_send_failed', 'Could not send the turn to the avatar', cause);
      return;
    }
    if (this.isDisposed()) return;
    record?.();
    this.deps.delivered?.(item.id, item.releasedAt);
    this.deps.emitTurn({ state: 'committed', turn_id: item.id, text: item.text, timing });
  }
  /** Withdraw a commit that was not delivered, so it can admit no brain call (best effort). */
  private withdraw(turnId: string): void {
    this.request({ action: 'cancel', turn_id: turnId }).catch((cause: unknown) => {
      this.deps.logger.warn('turn.cancel_failed', {
        turn_id: turnId,
        status: cause instanceof PersonaError ? (cause.status ?? null) : null,
      });
    });
  }
  /** Re-read the flag after an await; `dispose()` may have run meanwhile. */
  private isDisposed(): boolean {
    return this.disposed;
  }
  private fail(item: Pending, code: string, message: string, cause: unknown): void {
    if (this.disposed) return;
    this.deps.logger.warn(`turn.${code.slice(5)}`, {
      turn_id: item.id,
      status: cause instanceof PersonaError ? (cause.status ?? null) : null,
    });
    this.deps.emitError(new PersonaError(code, message, undefined, cause));
    this.deps.emitTurn({ state: 'failed', turn_id: item.id, text: item.text });
  }
  /** One bounded `/turn` request; aborted by the timeout or by dispose(). */
  private async request(body: TurnRequest): Promise<InputMode | undefined> {
    const controller = new AbortController();
    this.inFlight.add(controller);
    const deadline = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => {
        reject(new PersonaError('aborted', 'Turn request aborted'));
      });
    });
    const timer = this.deps.clock.setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    try {
      const applied = await Promise.race([this.deps.post(body, controller.signal), deadline]);
      return applied === 'hands_free' || applied === 'push_to_talk' ? applied : undefined;
    } finally {
      this.deps.clock.clearTimeout(timer);
      this.inFlight.delete(controller);
    }
  }
}
