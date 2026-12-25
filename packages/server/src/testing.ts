/** Stand-ins for providers and models, for the tests of your application. */
import { createHash } from 'node:crypto';
import { HttpNetworkError, HttpStatusError } from './http';
import { attemptKey, type Session } from './models';
import type { ProviderName } from './persona';
import type { ErrorKind, OwnedCall, ProviderAdapter, StartResult } from './providers/base';
import {
  finished,
  textDelta,
  type FinishReason,
  type LLMAdapter,
  type LLMEvent,
  type LLMRequest,
} from './brains/types';

// What a test needs to ask for a reply as a provider does.
export { pttTextHash } from './brain';
export { placeholder } from './marker';

interface FakeCall {
  sessionId: string;
  attemptKey: string | null;
  createdAt: Date | null;
}

/** Records starts and stops, without any network. */
export class FakeProviderAdapter implements ProviderAdapter {
  readonly name: ProviderName;
  /** Calls by their provider id. */
  readonly started = new Map<string, FakeCall>();
  readonly stopped = new Set<string>();
  private readonly tokenOnly: boolean;
  private readonly tokens = new Map<string, FakeCall>();

  /** With `tokenOnly` an Anam start is only a token, as with the real Anam. */
  constructor(name: ProviderName = 'tavus', options: { tokenOnly?: boolean } = {}) {
    this.name = name;
    this.tokenOnly = options.tokenOnly ?? false;
  }

  /** The id of the next call. */
  protected callId(session: Session): string {
    const key = attemptKey(session);
    return `fake-${session.id}${key ? `-${key}` : ''}`;
  }

  start(session: Session): Promise<StartResult> {
    const id = this.callId(session);
    const call = { sessionId: session.id, attemptKey: attemptKey(session), createdAt: new Date() };
    if (this.name === 'anam' && this.tokenOnly) {
      this.tokens.set(id, call);
      return Promise.resolve({ type: 'anam', session_token: id });
    }
    this.started.set(id, call);
    return Promise.resolve(
      this.name === 'anam'
        ? { type: 'anam', session_token: id, conversation_id: id }
        : {
            type: 'tavus',
            conversation_id: id,
            room_url: `https://daily.invalid/${id}`,
            meeting_token: 'fake-token',
          },
    );
  }

  /** Open the call of a `tokenOnly` start, as a browser does, and return its id. */
  openAnamSession(token: string): string {
    const call = this.tokens.get(token);
    if (!call) throw new Error('Unknown session token');
    this.tokens.delete(token);
    const hash = createHash('sha256').update(token).digest('hex');
    const id = [
      hash.slice(0, 8),
      hash.slice(8, 12),
      hash.slice(12, 16),
      hash.slice(16, 20),
      hash.slice(20, 32),
    ].join('-');
    this.started.set(id, { ...call, createdAt: new Date() });
    return id;
  }

  stop(providerSessionId: string): Promise<void> {
    this.stopped.add(providerSessionId);
    return Promise.resolve();
  }

  verifyOwner(providerSessionId: string, sessionId: string): Promise<boolean> {
    return Promise.resolve(this.started.get(providerSessionId)?.sessionId === sessionId);
  }

  ownedAttempt(providerSessionId: string, sessionId: string): Promise<string | null> {
    const call = this.started.get(providerSessionId);
    return Promise.resolve(call?.sessionId === sessionId ? call.attemptKey : null);
  }

  fetchTranscript(): Promise<null> {
    return Promise.resolve(null);
  }

  listActive(): Promise<OwnedCall[]> {
    return Promise.resolve(
      [...this.started]
        .filter(([id]) => !this.stopped.has(id))
        .map(([providerSessionId, call]) => ({ providerSessionId, ...call })),
    );
  }

  classifyError(error: unknown): ErrorKind {
    if (error instanceof HttpNetworkError) return 'failover';
    if (!(error instanceof HttpStatusError)) return 'fatal';
    if (error.status === 429 || error.status >= 500) return 'failover';
    return error.status >= 400 ? 'config' : 'fatal';
  }
}

/** One step of a scripted model: text, an end, a failure, or something to wait for. */
export type ScriptStep = string | { finish: FinishReason } | Error | Promise<unknown>;

/** Plays one script per request and repeats the last one. */
export class FakeLLM implements LLMAdapter {
  readonly name: string;
  readonly requests: LLMRequest[] = [];
  /** For each request, whether its stream was closed. */
  readonly closed: boolean[] = [];
  private readonly scripts: readonly (readonly ScriptStep[])[];

  constructor(scripts: readonly (readonly ScriptStep[])[] = [[]], options: { name?: string } = {}) {
    this.scripts = scripts;
    this.name = options.name ?? 'fake';
  }

  async *stream(request: LLMRequest): AsyncGenerator<LLMEvent, void> {
    const index = this.requests.length;
    this.requests.push(request);
    this.closed.push(false);
    request.signal.addEventListener('abort', () => {
      this.closed[index] = true;
    });
    try {
      for (const step of this.scripts[Math.min(index, this.scripts.length - 1)] ?? []) {
        if (typeof step === 'string') {
          if (step) yield textDelta(step);
        } else if (step instanceof Error) throw step;
        else if (step instanceof Promise) await step;
        else {
          yield finished(step.finish);
          return;
        }
      }
      yield finished('stop');
    } finally {
      this.closed[index] = true;
    }
  }
}
