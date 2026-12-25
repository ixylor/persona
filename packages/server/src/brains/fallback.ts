/** A chain of models: the next one answers when one fails, for the same reply. */
import {
  abortable,
  CancelledError,
  errorClass,
  isAborted,
  monotonic,
  TimeoutError,
  withDeadline,
} from '../async';
import { consoleLogger, logEvent, type LogFields, type Logger, type LogLevel } from '../logging';
import type { BrainContext, Message } from '../models';
import { dropOldest } from '../store';
import {
  finished,
  isLLMAdapter,
  LLMError,
  llmError,
  textDelta,
  type Brain,
  type FinishReason,
  type LLMAdapter,
  type LLMEvent,
} from './types';

/** What the avatar says when no model could answer. */
export const EXHAUSTED_LINE = "Sorry, I can't answer that right now.";

/** Every model of the chain failed to answer. */
export class BrainExhaustedError extends Error {
  override readonly name = 'BrainExhaustedError';
  readonly code = 'brain_exhausted';
}

export interface FallbackOptions {
  /** Words collected before the first ones are spoken, so a model may still fail unheard. */
  holdBackWords?: number;
  /** Longest time words are held back. */
  holdBackMaxSeconds?: number;
  firstTokenTimeoutSeconds?: number;
  /** Longest time between two pieces of text. */
  idleTimeoutSeconds?: number;
  /** Failures in a row after which a model is left out for a while. */
  breakerThreshold?: number;
  breakerCooldownSeconds?: number;
  /** Said when every model failed. `""` says nothing. */
  exhaustedLine?: string;
  /** How long a session's choice of model is remembered. */
  sessionTtlSeconds?: number;
  maxSessions?: number;
  /** Monotonic seconds. Replace it in tests. */
  clock?: () => number;
  logger?: Logger;
}

interface ChainSession {
  last: number;
  /** Models before this one refused and are not asked again in this call. */
  start: number;
  active: string | null;
  reason: string | null;
}

interface Circuit {
  failures: number;
  /** While set, the model is left out until this time; then one request tries it. */
  until: number | null;
  trial: boolean;
}

function closedCircuit(): Circuit {
  return { failures: 0, until: null, trial: false };
}

type Failure = 'error' | 'timeout' | 'empty' | 'refusal' | 'content_filter';

function isRefusal(kind: Failure | FinishReason): kind is 'refusal' | 'content_filter' {
  return kind === 'refusal' || kind === 'content_filter';
}

function checkedOrder(names: unknown, llms: ReadonlyMap<string, unknown>): readonly string[] {
  if (!Array.isArray(names) || names.length === 0)
    throw new Error('brain_order must be a non-empty list of names');
  const seen = new Set<string>();
  for (const name of names as unknown[]) {
    if (typeof name !== 'string' || !llms.has(name) || seen.has(name))
      throw new Error(`brain_order: missing or duplicate entry '${String(name)}'`);
    seen.add(name);
  }
  return [...seen];
}

/** Call a brain, whichever kind it is. */
export function callBrain(brain: Brain, ctx: BrainContext): AsyncIterable<string> {
  return typeof brain === 'function' ? brain(ctx) : brain.respond(ctx);
}

/** Read an application's brain function as one of the models. */
async function* asEvents(brain: Brain, ctx: BrainContext): AsyncGenerator<LLMEvent> {
  for await (const text of callBrain(brain, ctx)) if (text) yield textDelta(text);
  yield finished('stop');
}

/** End an iterator without waiting for it: one that ignores its signal may never answer. */
export function closeIterator(
  iterator: AsyncIterator<unknown>,
  failed?: (error: unknown) => void,
): void {
  void (async () => {
    try {
      await iterator.return?.();
    } catch (error) {
      failed?.(error);
    }
  })();
}

/**
 * Asks models in order until one answers. Which model a call uses, and which models are left out
 * for now, is remembered in this process only.
 */
export class FallbackBrain {
  /** @internal */
  readonly order: readonly string[];
  /** @internal */
  readonly exhaustedLine: string;
  private readonly llms: ReadonlyMap<string, LLMAdapter | Brain>;
  private readonly words: number;
  private readonly holdMs: number;
  private readonly firstMs: number;
  private readonly idleMs: number;
  private readonly threshold: number;
  private readonly cooldown: number;
  private readonly ttl: number;
  private readonly limit: number;
  private readonly clock: () => number;
  private readonly logger: Logger;
  private readonly sessions = new Map<string, ChainSession>();
  private readonly circuits = new Map<string, Circuit>();

  constructor(
    llms: Readonly<Record<string, LLMAdapter | Brain>>,
    order: readonly string[],
    options: FallbackOptions = {},
  ) {
    this.llms = new Map(Object.entries(llms));
    this.order = checkedOrder(order, this.llms);
    this.words = options.holdBackWords ?? 3;
    this.limit = options.maxSessions ?? 10_000;
    this.threshold = options.breakerThreshold ?? 3;
    if (this.limit < 1 || this.threshold < 1 || this.words < 0)
      throw new Error('Invalid maxSessions, breakerThreshold or holdBackWords');
    this.holdMs = (options.holdBackMaxSeconds ?? 0.6) * 1000;
    this.firstMs = (options.firstTokenTimeoutSeconds ?? 6) * 1000;
    this.idleMs = (options.idleTimeoutSeconds ?? 10) * 1000;
    this.cooldown = options.breakerCooldownSeconds ?? 30;
    this.exhaustedLine = options.exhaustedLine ?? EXHAUSTED_LINE;
    this.ttl = options.sessionTtlSeconds ?? 7200;
    this.clock = options.clock ?? (() => monotonic() / 1000);
    this.logger = options.logger ?? consoleLogger();
    for (const name of this.llms.keys()) this.circuits.set(name, closedCircuit());
  }

  /** The model that answers this call now, or was asked last. */
  activeLlm(sessionId: string): string | null {
    return this.lookup(sessionId)?.active ?? null;
  }

  /** Why the call moved to another model the last time. */
  switchReason(sessionId: string): string | null {
    return this.lookup(sessionId)?.reason ?? null;
  }

  /** @internal The names in an order that are models, not brain functions of the application. */
  modelsIn(order: readonly string[]): string[] {
    return order.filter((name) => isLLMAdapter(this.llms.get(name)));
  }

  /** @internal True when the entry can be asked at all. */
  has(name: string): boolean {
    const entry = this.llms.get(name);
    return typeof entry === 'function' || entry instanceof FallbackBrain || isLLMAdapter(entry);
  }

  /** @internal Forget a session that was only used for one request. */
  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Check that every model can be used, for example that its package is installed. */
  async ready(): Promise<void> {
    for (const llm of this.llms.values())
      if (isLLMAdapter(llm) || llm instanceof FallbackBrain) await llm.ready?.();
  }

  /** Release what the models hold. */
  async close(): Promise<void> {
    const results = await Promise.allSettled(
      [...new Set(this.llms.values())].map(async (llm) => {
        await (llm as { close?: () => Promise<void> | void }).close?.();
      }),
    );
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }

  /** @internal Ask one model for a word, to see that it works. */
  async probe(name: string, ctx: BrainContext): Promise<void> {
    const probe: Message = { role: 'user', content: 'Reply only with OK.' };
    const stop = new AbortController();
    const context = ctx.with({
      messages: [probe],
      signal: AbortSignal.any([ctx.signal, stop.signal]),
    });
    const iterator = this.events(name, context, context.persona.prompt)[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await abortable(iterator.next(), context.signal);
        if (next.done) break;
        if (next.value.type === 'text' && next.value.text.trim()) return;
      }
    } finally {
      stop.abort();
      closeIterator(iterator);
    }
    throw new BrainExhaustedError('The primary brain returned no spoken text.');
  }

  /** Write one reply. After a failure the next model continues what was already spoken. */
  async *respond(ctx: BrainContext): AsyncGenerator<string, void> {
    const order = ctx.brainOrder ? checkedOrder(ctx.brainOrder, this.llms) : this.order;
    const now = this.clock();
    const state = this.remember(ctx.sessionId, now);
    const candidates = order.map((name, index) => ({ name, index })).slice(state.start);
    const ready = candidates.filter(({ name }) => {
      const { trial, until } = this.circuit(name);
      return !trial && (until === null || until <= now);
    });
    const tried: string[] = [];
    let released = '';
    let kind: Failure = 'empty';
    for (const { name, index } of ready.length ? ready : candidates) {
      if (ctx.cancelled) return;
      // Another reply of this call may have moved on while this one was streaming.
      if (index < state.start) continue;
      const circuit = this.circuit(name);
      const trial = circuit.until !== null;
      if (trial) {
        const isOpen = circuit.until !== null && circuit.until > this.clock();
        if (circuit.trial || (ready.length > 0 && isOpen)) continue;
        circuit.trial = true;
      }
      const previous = tried.at(-1);
      if (previous !== undefined) {
        state.reason = kind;
        this.log(ctx, 'info', 'brain.llm.switched', {
          from_llm: previous,
          to_llm: name,
          reason: kind,
          sticky: isRefusal(kind),
        });
      }
      tried.push(name);
      state.active = name;
      const before = released.length;
      let spoken = false;
      let failure: LLMError | null = null;
      kind = 'empty';
      try {
        try {
          for await (const item of this.attempt(name, ctx, continuing(ctx, released))) {
            if (typeof item === 'string') {
              released += item;
              spoken ||= item.trim() !== '';
              yield item;
            } else if (isRefusal(item.reason)) kind = item.reason;
            else if (spoken || before > 0) {
              // A continuation may have nothing to add.
              this.record(name, null, ctx, circuit, trial);
              return;
            }
          }
        } catch (error) {
          if (error instanceof CancelledError) return;
          failure = llmError(error);
          ({ kind } = failure);
        }
        if (isAborted(ctx.signal)) return;
        if (isRefusal(kind))
          // The last model keeps answering: refusing one message must not end the talk.
          state.start = Math.max(state.start, Math.min(index + 1, order.length - 1));
        this.record(name, kind, ctx, circuit, trial);
      } finally {
        if (trial) circuit.trial = false;
      }
      this.log(ctx, 'warn', 'brain.llm.failed', {
        llm: name,
        kind,
        status: failure?.status ?? null,
        error_class: failure?.errorClass ?? null,
        released: released.length > before,
      });
    }
    if (ctx.cancelled) return;
    this.log(ctx, 'error', 'brain.llm.exhausted', { tried });
    const line = ctx.brainExhaustedLine ?? this.exhaustedLine;
    if (line) yield line;
    throw new BrainExhaustedError('No model could answer.');
  }

  private events(name: string, ctx: BrainContext, system: string): AsyncIterable<LLMEvent> {
    const llm = this.llms.get(name);
    if (llm === undefined) throw new Error(`Unknown model '${name}'`);
    if (isLLMAdapter(llm))
      return llm.stream({
        system,
        messages: ctx.messages.map((message) => ({ ...message })),
        sessionId: ctx.sessionId,
        generationId: ctx.generationId,
        signal: ctx.signal,
      });
    return asEvents(llm, ctx.with({ persona: { ...ctx.persona, prompt: system } }));
  }

  /** Stream one model: hold back its first words, and give up when it is too slow. */
  private async *attempt(
    name: string,
    ctx: BrainContext,
    system: string,
  ): AsyncGenerator<string | { reason: FinishReason }, void> {
    const stop = new AbortController();
    const signal = AbortSignal.any([ctx.signal, stop.signal]);
    let deadline = Math.min(monotonic() + this.firstMs, ctx.firstTokenDeadline ?? Infinity);
    let releaseAt: number | null = null;
    let isReleased = false;
    let spoken = false;
    let held = '';
    let read: Promise<IteratorResult<LLMEvent>> | null = null;
    const iterator = this.events(name, ctx.with({ signal }), system)[Symbol.asyncIterator]();
    try {
      while (!ctx.cancelled) {
        // Only one read at a time, and the hold timer never gives one up.
        read ??= iterator.next();
        let next: IteratorResult<LLMEvent>;
        try {
          next = await abortable(
            withDeadline(read, Math.min(deadline, releaseAt ?? Infinity)),
            ctx.signal,
          );
        } catch (error) {
          if (!(error instanceof TimeoutError) || isAborted(ctx.signal)) throw error;
          if (releaseAt === null || deadline <= releaseAt)
            throw new LLMError('timeout', null, errorClass(error), { cause: error });
          isReleased = true;
          releaseAt = null;
          yield held;
          held = '';
          continue;
        }
        read = null;
        if (next.done) throw new LLMError('error', null, 'UnfinishedStream');
        const event = next.value;
        if (event.type === 'finished') {
          if (!isRefusal(event.reason) && spoken && held) yield held;
          yield { reason: event.reason };
          return;
        }
        if (!event.text) continue;
        spoken ||= event.text.trim() !== '';
        deadline = monotonic() + this.idleMs;
        if (isReleased) {
          yield event.text;
          continue;
        }
        held += event.text;
        releaseAt ??= monotonic() + this.holdMs;
        if (this.words === 0 || (held.match(/\S+\s/g)?.length ?? 0) >= this.words) {
          isReleased = true;
          releaseAt = null;
          yield held;
          held = '';
        }
      }
    } finally {
      stop.abort();
      if (read) read.catch(() => undefined);
      closeIterator(iterator);
    }
  }

  private remember(sessionId: string, now: number): ChainSession {
    const state = this.lookup(sessionId) ?? { last: now, start: 0, active: null, reason: null };
    state.last = now;
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, state);
    dropOldest(this.sessions, this.limit);
    return state;
  }

  private lookup(sessionId: string): ChainSession | undefined {
    const state = this.sessions.get(sessionId);
    if (state === undefined || this.clock() - state.last < this.ttl) return state;
    this.sessions.delete(sessionId);
    return undefined;
  }

  private circuit(name: string): Circuit {
    return this.circuits.get(name) ?? closedCircuit();
  }

  /** Count a failure, or close the circuit after an answer (`kind` is `null`). */
  private record(
    name: string,
    kind: Failure | null,
    ctx: BrainContext,
    circuit: Circuit,
    trial: boolean,
  ): void {
    // Another request replaced this circuit or is trying the model right now.
    if (this.circuits.get(name) !== circuit || (circuit.trial && !trial)) return;
    if (kind === null) {
      if (circuit.until !== null) this.log(ctx, 'info', 'brain.llm.circuit_closed', { llm: name });
      this.circuits.set(name, closedCircuit());
    } else if (kind === 'error' || kind === 'timeout') {
      circuit.failures += 1;
      if (circuit.failures < this.threshold && circuit.until === null) return;
      circuit.until = this.clock() + this.cooldown;
      this.log(ctx, 'warn', 'brain.llm.circuit_opened', {
        llm: name,
        failures: circuit.failures,
        cooldown_s: this.cooldown,
      });
    }
  }

  private log(ctx: BrainContext, level: LogLevel, event: string, fields: LogFields): void {
    logEvent(this.logger, level, event, {
      session_id: ctx.sessionId,
      generation_id: ctx.generationId,
      ...fields,
    });
  }
}

/** The system prompt, and what was already spoken when a model takes over in mid-reply. */
function continuing(ctx: BrainContext, released: string): string {
  const { prompt } = ctx.persona;
  if (!released) return prompt;
  return (
    `${prompt}\n\nYou were cut off while answering the last user message. You had already said: ` +
    `"${released}". Continue exactly from there without repeating any of it.`
  );
}
