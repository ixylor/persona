import { PersonaError } from './errors';
import { normalizeTurnText, randomId } from './turn';
import type { Clock } from './timers';
import type { TranscriptEvent } from './transcript';

/** Longest text for one line, as the server counts it. */
export const MAX_LINE_CHARS = 1000;
/** Longest wait for the provider to take a line. */
const SEND_TIMEOUT_MS = 8000;
/** A line the provider took, but whose speech it never reported, is over after this long. */
const SPEECH_TIMEOUT_MS = 10_000;
/** How long the provider's transcript of a finished line is still recognised. */
const LATE_MS = 8000;

/** A line the server hands out in its heartbeat answer. */
export interface ServerLine {
  id: string;
  text: string;
}
/** Collaborators of the say queue; injected so tests need no provider or network. */
export interface SayDeps {
  clock: Clock;
  /** True while a provider is live and nobody is speaking. */
  ready(): boolean;
  /** Have the avatar speak; resolves once the provider took the text. */
  send(text: string): Promise<void>;
  /** Show the line in the transcript. */
  show(id: string, text: string, final: boolean, interrupted: boolean): void;
  /** Tell the server whether the avatar could say it; `text` only for lines of this browser. */
  report(body: { id: string; text?: string; ok?: boolean }): void;
  failed(cause: unknown): void;
}
interface Line extends ServerLine {
  /** From this browser, not from the server. */
  own: boolean;
  done(spoken: boolean): void;
}
interface Current {
  line: Line;
  accepted: boolean;
  started: boolean;
  /** Its speech ended before the provider's answer arrived. */
  over: boolean;
  interrupted: boolean;
  text: string;
  timer?: ReturnType<typeof setTimeout>;
}

/** Letters and digits only: providers write punctuation and spaces their own way. */
function spoken(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}
/** Return the words as the avatar will say them; rejects empty and very long text. */
export function sayText(text: string): string {
  const line = normalizeTurnText(text);
  if (!line) throw new PersonaError('say_empty', 'There is nothing to say');
  if (line.length > MAX_LINE_CHARS)
    throw new PersonaError('say_too_long', `At most ${MAX_LINE_CHARS} characters can be said`);
  return line;
}

/**
 * Words the application has the avatar say, one line at a time and never over somebody: a line
 * waits until the user and the avatar are silent and an expected answer has been given.
 */
export class SayQueue {
  private readonly queue: Line[] = [];
  private current?: Current;
  /** The line spoken last, whose transcript may still arrive. */
  private last?: { text: string; at: number };
  /** Provider message ids that belong to lines. */
  private readonly messages = new Set<string>();
  /** Lines of the server: undefined while waiting, then whether the avatar said them. */
  private readonly taken = new Map<string, boolean | undefined>();
  private answerUntil = 0;
  private waiting?: ReturnType<typeof setTimeout>;
  private disposed = false;
  constructor(private readonly deps: SayDeps) {}
  /** Queue a line of this browser; resolves with whether the avatar said it. */
  add(text: string): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return new Promise((done) => {
      this.queue.push({ id: randomId(), text, own: true, done });
      this.wake();
    });
  }
  /** Take the lines the server has waiting. It repeats each one until it was reported. */
  take(lines: ServerLine[]): void {
    // A line it no longer repeats was withdrawn, e.g. "are you still there?" once somebody is.
    const wanted = new Set(lines.map((line) => line.id));
    for (const line of this.queue.filter((item) => !item.own && !wanted.has(item.id))) {
      this.queue.splice(this.queue.indexOf(line), 1);
      this.taken.delete(line.id);
    }
    for (const { id, text } of lines) {
      if (this.taken.has(id)) {
        const said = this.taken.get(id);
        if (said !== undefined) this.deps.report({ id, ok: said });
        continue;
      }
      this.taken.set(id, undefined);
      this.queue.push({ id, text, own: false, done: (said) => this.taken.set(id, said) });
    }
    this.wake();
  }
  /** Somebody spoke to the avatar: leave it time to answer first. */
  expectAnswer(ms: number): void {
    this.answerUntil = Math.max(this.answerUntil, this.deps.clock.now() + ms);
  }
  /** The avatar answers, or there is nothing to answer. */
  answered(): void {
    this.answerUntil = 0;
  }
  /** Say the next line if nobody is speaking. */
  wake(): void {
    if (this.waiting !== undefined) this.deps.clock.clearTimeout(this.waiting);
    this.waiting = undefined;
    if (this.disposed || this.current || !this.queue.length || !this.deps.ready()) return;
    const wait = this.answerUntil - this.deps.clock.now();
    if (wait > 0) {
      this.waiting = this.deps.clock.setTimeout(() => {
        this.wake();
      }, wait);
      return;
    }
    const line = this.queue.shift();
    if (line) this.start(line);
  }
  private start(line: Line): void {
    const current: Current = {
      line,
      accepted: false,
      started: false,
      over: false,
      interrupted: false,
      text: line.text,
    };
    this.current = current;
    const settle = (cause?: unknown): void => {
      if (this.current !== current || current.accepted) return; // cut off, or timed out
      this.clearTimer(current);
      if (cause !== undefined) {
        this.current = undefined;
        this.deps.failed(cause);
        if (!line.own) this.deps.report({ id: line.id, ok: false });
        line.done(false);
        this.wake();
        return;
      }
      current.accepted = true;
      this.deps.show(line.id, line.text, false, false);
      this.deps.report(line.own ? { id: line.id, text: line.text } : { id: line.id });
      line.done(true);
      if (current.over) this.finish();
      else if (!current.started)
        current.timer = this.deps.clock.setTimeout(() => {
          this.finish();
        }, SPEECH_TIMEOUT_MS);
    };
    current.timer = this.deps.clock.setTimeout(() => {
      settle(new PersonaError('say_timeout', 'The provider did not take the words'));
    }, SEND_TIMEOUT_MS);
    this.deps.send(line.text).then(
      () => {
        settle();
      },
      (cause: unknown) => {
        settle(cause ?? new PersonaError('provider_error', 'Provider failed'));
      },
    );
  }
  private clearTimer(current: Current): void {
    if (current.timer !== undefined) this.deps.clock.clearTimeout(current.timer);
    current.timer = undefined;
  }
  /** The avatar began or stopped speaking; returns whether this is one of the lines. */
  avatar(speaking: boolean): boolean {
    const current = this.current;
    if (!current) return false;
    if (speaking) {
      current.started = true;
      if (current.accepted) this.clearTimer(current);
    } else if (current.started) this.finish();
    return true;
  }
  /** Returns true for the provider's own transcript of a line, which is shown already. */
  transcript(event: TranscriptEvent): boolean {
    if (event.role !== 'assistant') return false;
    const { current } = this;
    const heard = spoken(event.text);
    if (current && heard && spoken(current.line.text).startsWith(heard)) {
      this.messages.add(event.id);
    } else {
      if (!this.messages.has(event.id) && !this.isLate(event, heard)) return false;
      return true;
    }
    if (event.interrupted) {
      current.interrupted = true;
      current.text = event.text;
    }
    if (event.final && !current.started) this.finish();
    return true;
  }
  /**
   * The final transcript of the line spoken last, once. Only the whole line counts: an answer of
   * the LLM may begin with the same words.
   */
  private isLate(event: TranscriptEvent, heard: string): boolean {
    const { last } = this;
    if (!last || !event.final || this.deps.clock.now() - last.at > LATE_MS) return false;
    if (spoken(last.text) !== heard) return false;
    this.last = undefined;
    return true;
  }
  private finish(): void {
    const current = this.current;
    if (!current) return;
    if (!current.accepted) {
      current.over = true;
      return;
    }
    this.clearTimer(current);
    this.current = undefined;
    this.last = { text: current.line.text, at: this.deps.clock.now() };
    this.deps.show(current.line.id, current.text, true, current.interrupted);
    this.wake();
  }
  /** The provider is gone: a line it did not take waits for the next one. */
  cut(): void {
    const current = this.current;
    if (!current) return;
    if (current.accepted) {
      current.interrupted = true;
      this.finish();
      return;
    }
    this.clearTimer(current);
    this.current = undefined;
    this.queue.unshift(current.line);
  }
  /** The call is over: nothing more is said. */
  dispose(): void {
    this.cut();
    this.disposed = true;
    if (this.waiting !== undefined) this.deps.clock.clearTimeout(this.waiting);
    this.waiting = undefined;
    for (const line of this.queue.splice(0)) line.done(false);
  }
}
