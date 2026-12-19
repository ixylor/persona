import { PersonaError } from './errors';
import type { Logger } from './logger';
import type { Clock } from './timers';
import type { TranscriptEvent } from './transcript';

/** Input mode of a session. */
export type InputMode = 'hands_free' | 'push_to_talk';
/** Phase of one push-to-talk turn (one hold). */
export type TurnState = 'listening' | 'settling' | 'committed' | 'empty' | 'failed';
/** Progress of one push-to-talk turn, for live captions and status. */
export interface TurnEvent {
  state: TurnState;
  /** Client-generated id of the hold, `[A-Za-z0-9_-]{1,64}`. */
  turn_id: string;
  /** Text heard so far (listening/settling) or the committed text. Absent when empty. */
  text?: string;
}
/** Body of `POST /sessions/{sid}/turn`. */
export type TurnRequest =
  { action: 'mode'; mode: InputMode } | { action: 'commit'; turn_id: string; text_sha256: string };
/** Collaborators of the turn controller; injected so tests need no network or real timers. */
export interface TurnDeps {
  clock: Clock;
  logger: Logger;
  /** Send a turn request to the SDK server; resolves on a 2xx answer. */
  post(body: TurnRequest, signal: AbortSignal): Promise<void>;
  /** Hand the committed text to the active provider as one user message. */
  deliver(text: string): Promise<void> | void;
  /** Record the committed text as the single user transcript entry of this turn. */
  record(text: string, turnId: string): void;
  emitTurn(event: TurnEvent): void;
  emitError(error: PersonaError): void;
  hash?: (text: string) => Promise<string>;
  newId?: () => string;
}

/** Quiet time after the last transcript piece before a released turn is committed. */
const QUIET_MS = 300;
/** Longest wait after release for trailing transcript pieces. */
const SETTLE_CAP_MS = 800;
/** Upper bound for each `/turn` request. */
const REQUEST_TIMEOUT_MS = 2000;
/** How long a provider echo of a committed message is recognised. */
const ECHO_WINDOW_MS = 8000;
/** Backoff for transient mode failures (network, 5xx, 429). */
const MODE_RETRY_MS = [500, 1000, 2000];
/** Remembered echo transcript ids (bounded). */
const ECHO_ID_LIMIT = 100;

/** Collapse whitespace the same way the server does before hashing. */
export function normalizeTurnText(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(' ');
}
/** Lowercase hex SHA-256 of the UTF-8 text (Web Crypto; needs a secure context). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
function randomId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
function isTransient(cause: unknown): boolean {
  const status = cause instanceof PersonaError ? cause.status : undefined;
  return status === undefined || status >= 500 || status === 429;
}

interface Piece {
  text: string;
  final: boolean;
}
interface Turn {
  id: string;
  pieces: Map<string, Piece>;
  phase: 'holding' | 'settling';
  quiet?: ReturnType<typeof setTimeout>;
  cap?: ReturnType<typeof setTimeout>;
}

/**
 * Push-to-talk turn buffer. Collects the provider's user transcript while the talk key is
 * held, commits it on release (server hash first, then the provider user message) and keeps
 * hold fragments and provider echoes out of the session transcript.
 */
export class TurnController {
  private mode: InputMode;
  private turn?: Turn;
  private disposed = false;
  private commits: Promise<void> = Promise.resolve();
  private readonly inFlight = new Set<AbortController>();
  private readonly recent: Array<{ text: string; at: number }> = [];
  private readonly echoIds = new Set<string>();
  private modeVersion = 0;
  private modeRetry?: ReturnType<typeof setTimeout>;
  private readonly hash: (text: string) => Promise<string>;
  private readonly newId: () => string;
  constructor(
    private readonly deps: TurnDeps,
    mode: InputMode,
  ) {
    this.mode = mode;
    this.hash = deps.hash ?? sha256Hex;
    this.newId = deps.newId ?? randomId;
  }
  /** Change the input mode: an active hold is committed first, then the server is told. */
  setMode(mode: InputMode): Promise<void> {
    if (this.disposed || mode === this.mode) return Promise.resolve();
    this.mode = mode;
    if (this.turn) this.finish(this.turn);
    return this.syncMode();
  }
  /** Tell the server the current input mode (after connect and after every failover). */
  syncMode(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const version = ++this.modeVersion;
    if (this.modeRetry) this.deps.clock.clearTimeout(this.modeRetry);
    this.modeRetry = undefined;
    return this.sendMode(this.mode, version, 0);
  }
  private async sendMode(mode: InputMode, version: number, attempt: number): Promise<void> {
    try {
      await this.request({ action: 'mode', mode });
    } catch (cause) {
      if (this.disposed || version !== this.modeVersion) return;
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
          void this.sendMode(mode, version, attempt + 1);
        }, delay);
    }
  }
  /** Start a hold. A turn still settling is committed first, so nothing said is lost. */
  press(): void {
    if (this.disposed || this.mode !== 'push_to_talk' || this.turn?.phase === 'holding') return;
    if (this.turn) this.finish(this.turn);
    const turn: Turn = { id: this.newId(), pieces: new Map(), phase: 'holding' };
    this.turn = turn;
    this.deps.emitTurn({ state: 'listening', turn_id: turn.id, text: '' });
  }
  /** End a hold and wait briefly for the provider's trailing transcript. */
  release(): void {
    const turn = this.turn;
    if (this.disposed || turn?.phase !== 'holding') return;
    turn.phase = 'settling';
    this.deps.emitTurn({ state: 'settling', turn_id: turn.id, text: this.text(turn) });
    if (this.complete(turn)) {
      this.finish(turn);
      return;
    }
    turn.cap = this.deps.clock.setTimeout(() => {
      this.finish(turn);
    }, SETTLE_CAP_MS);
    this.restartQuiet(turn);
  }
  /**
   * Route one provider transcript event. Returns true when the event is consumed here and
   * must not enter the session transcript (hold fragments, provider echoes, and any user
   * fragment in push-to-talk mode, whose only user entries are committed turns).
   */
  handleTranscript(event: TranscriptEvent): boolean {
    if (this.disposed || event.role !== 'user') return false;
    if (this.isEcho(event)) return true;
    if (this.mode !== 'push_to_talk') return false;
    const turn = this.turn;
    if (!turn) return true;
    const previous = turn.pieces.get(event.id);
    if (previous?.final && !event.final) return true;
    turn.pieces.set(event.id, { text: event.text, final: event.final });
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
  /** Cancel every pending wait, retry and commit; later calls do nothing. */
  dispose(): void {
    this.disposed = true;
    if (this.turn) this.clearTimers(this.turn);
    this.turn = undefined;
    if (this.modeRetry) this.deps.clock.clearTimeout(this.modeRetry);
    this.modeRetry = undefined;
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
  }
  private isEcho(event: TranscriptEvent): boolean {
    if (this.echoIds.has(event.id)) return true;
    const now = this.deps.clock.now();
    while (this.recent[0] && now - this.recent[0].at > ECHO_WINDOW_MS) this.recent.shift();
    const text = normalizeTurnText(event.text);
    const index = this.recent.findIndex((item) => item.text === text);
    if (index < 0) return false;
    // Single use: the same words in a later hold are a new turn, not an echo.
    this.recent.splice(index, 1);
    this.echoIds.add(event.id);
    if (this.echoIds.size > ECHO_ID_LIMIT)
      this.echoIds.delete(this.echoIds.values().next().value ?? '');
    return true;
  }
  private text(turn: Turn): string {
    return normalizeTurnText([...turn.pieces.values()].map((piece) => piece.text).join(' '));
  }
  private complete(turn: Turn): boolean {
    return turn.pieces.size > 0 && [...turn.pieces.values()].every((piece) => piece.final);
  }
  private restartQuiet(turn: Turn): void {
    if (turn.quiet) this.deps.clock.clearTimeout(turn.quiet);
    turn.quiet = this.deps.clock.setTimeout(() => {
      this.finish(turn);
    }, QUIET_MS);
  }
  private clearTimers(turn: Turn): void {
    if (turn.quiet) this.deps.clock.clearTimeout(turn.quiet);
    if (turn.cap) this.deps.clock.clearTimeout(turn.cap);
    turn.quiet = undefined;
    turn.cap = undefined;
  }
  /** Close the turn with what was heard; commits run one after another, in press order. */
  private finish(turn: Turn): void {
    this.clearTimers(turn);
    this.turn = undefined;
    const text = this.text(turn);
    if (!text) {
      this.deps.emitTurn({ state: 'empty', turn_id: turn.id });
      return;
    }
    // Known before the provider can echo it back, even while the commit is in flight.
    this.recent.push({ text, at: this.deps.clock.now() });
    this.commits = this.commits
      .then(() => this.commit(turn.id, text))
      .catch((cause: unknown) => {
        // A throwing collaborator must not stall later commits.
        this.deps.logger.error('turn.commit_crashed', {
          turn_id: turn.id,
          error_class: cause instanceof Error ? cause.name : 'unknown',
        });
      });
  }
  private async commit(turnId: string, text: string): Promise<void> {
    if (this.disposed) return;
    try {
      await this.request({ action: 'commit', turn_id: turnId, text_sha256: await this.hash(text) });
    } catch (cause) {
      this.fail(turnId, text, 'turn_commit_failed', 'Could not commit the turn', cause);
      return;
    }
    if (this.isDisposed()) return;
    this.deps.record(text, turnId);
    try {
      await this.deps.deliver(text);
    } catch (cause) {
      this.fail(turnId, text, 'turn_send_failed', 'Could not send the turn to the avatar', cause);
      return;
    }
    if (!this.isDisposed()) this.deps.emitTurn({ state: 'committed', turn_id: turnId, text });
  }
  /** Re-read the flag after an await; `dispose()` may have run meanwhile. */
  private isDisposed(): boolean {
    return this.disposed;
  }
  private fail(turnId: string, text: string, code: string, message: string, cause: unknown): void {
    if (this.disposed) return;
    this.deps.logger.warn(`turn.${code.slice(5)}`, {
      turn_id: turnId,
      status: cause instanceof PersonaError ? (cause.status ?? null) : null,
    });
    this.deps.emitError(new PersonaError(code, message, undefined, cause));
    this.deps.emitTurn({ state: 'failed', turn_id: turnId, text });
  }
  /** One bounded `/turn` request; aborted by the timeout or by dispose(). */
  private async request(body: TurnRequest): Promise<void> {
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
      await Promise.race([this.deps.post(body, controller.signal), deadline]);
    } finally {
      this.deps.clock.clearTimeout(timer);
      this.inFlight.delete(controller);
    }
  }
}
