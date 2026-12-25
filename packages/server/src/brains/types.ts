/** What a text model does for a voice call: stream words to speak, then say how it ended. */
import type { BrainFunction, Message } from '../models';
import type { FallbackBrain } from './fallback';

/** One reply to write, including the current user turn. */
export interface LLMRequest {
  readonly system: string;
  readonly messages: readonly Message[];
  readonly sessionId: string;
  readonly generationId: string;
  /** Aborts when the reply is no longer wanted. Give it to the model's client. */
  readonly signal: AbortSignal;
}

/** How a model finished. */
export type FinishReason = 'stop' | 'length' | 'refusal' | 'content_filter';

/** Words to speak, or the end of the reply. */
export type LLMEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'finished'; readonly reason: FinishReason };

export function textDelta(text: string): LLMEvent {
  return { type: 'text', text };
}

export function finished(reason: FinishReason): LLMEvent {
  return { type: 'finished', reason };
}

/** A model could not answer. Carries no request data; the original error is its `cause`. */
export class LLMError extends Error {
  override readonly name = 'LLMError';
  constructor(
    readonly kind: 'error' | 'timeout',
    readonly status: number | null = null,
    readonly errorClass = 'LLMError',
    options?: ErrorOptions,
  ) {
    super(kind, options);
  }
}

/** A streaming text model. */
export interface LLMAdapter {
  readonly name: string;
  /** Yield words to speak, then exactly one `finished`, or throw {@link LLMError}. */
  stream(request: LLMRequest): AsyncIterable<LLMEvent>;
  /** Throw when the adapter cannot work, for example because its package is missing. */
  ready?(): Promise<void>;
  /** Release what the adapter holds when the server stops. */
  close?(): Promise<void> | void;
}

/** What answers the user: your own function, or a chain of models. */
export type Brain = BrainFunction | FallbackBrain;

export function isLLMAdapter(value: unknown): value is LLMAdapter {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { name?: unknown }).name === 'string' &&
    typeof (value as { stream?: unknown }).stream === 'function'
  );
}

/** Turn any failure of a model's client into a safe {@link LLMError}. */
export function llmError(error: unknown): LLMError {
  if (error instanceof LLMError) return error;
  if (!(error instanceof Error)) return new LLMError('error', null, typeof error);
  const name = error.name === 'Error' ? error.constructor.name : error.name;
  const { status, code } = error as { status?: unknown; code?: unknown };
  const answered = [status, code].find((value) => typeof value === 'number');
  if (typeof answered === 'number') return new LLMError('error', answered, name, { cause: error });
  const kind = /Timeout/.test(name + error.constructor.name) ? 'timeout' : 'error';
  return new LLMError(kind, null, name, { cause: error });
}

/**
 * Join neighbouring turns of the same speaker, and move an opening turn of the assistant into the
 * system prompt: some models only accept turns that alternate and begin with the user.
 */
export function alternating(request: LLMRequest): { system: string; turns: Message[] } {
  const turns: Message[] = [];
  for (const message of request.messages) {
    const last = turns.at(-1);
    if (last?.role === message.role) last.content += `\n\n${message.content}`;
    else turns.push({ ...message });
  }
  const [opening, ...rest] = turns;
  if (opening?.role !== 'assistant') return { system: request.system, turns };
  return {
    system: `${request.system}\n\nYou opened the conversation by saying: ${opening.content}`,
    turns: rest,
  };
}

/** Loads an optional package once, and explains what to install when it is missing. */
export function optionalPackage<T>(name: string, load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => {
    loaded ??= load().catch((error: unknown) => {
      loaded = undefined;
      throw new Error(`This model needs the package ${name}: npm install ${name}`, {
        cause: error,
      });
    });
    return loaded;
  };
}
