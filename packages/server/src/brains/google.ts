/** Gemini, through the Gemini API or Vertex AI. */
import type { GoogleGenAI } from '@google/genai';
import {
  alternating,
  finished,
  llmError,
  optionalPackage,
  textDelta,
  type FinishReason,
  type LLMAdapter,
  type LLMEvent,
  type LLMRequest,
} from './types';

type Client = Pick<GoogleGenAI, 'models'>;

export interface GoogleBrainOptions {
  model: string;
  apiKey?: string;
  /** Use Vertex AI with the credentials of the machine. */
  vertexai?: boolean;
  project?: string;
  location?: string;
  /** Your own client, for example with a proxy. */
  client?: { readonly models: object };
  name?: string;
  maxOutputTokens?: number;
}

const FILTERED: ReadonlySet<string> = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'RECITATION',
  'IMAGE_SAFETY',
]);

const sdk = optionalPackage('@google/genai', () => import('@google/genai'));

/** Streams the words of a Gemini model, without its thoughts. */
export class GoogleBrain implements LLMAdapter {
  readonly name: string;
  private client: Client | undefined;

  constructor(private readonly options: GoogleBrainOptions) {
    this.name = options.name ?? 'google';
    this.client = options.client as Client | undefined;
  }

  async ready(): Promise<void> {
    await this.connect();
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    const { GoogleGenAI } = await sdk();
    const { apiKey, vertexai, project, location } = this.options;
    this.client ??= new GoogleGenAI(
      vertexai
        ? { vertexai, project, location, httpOptions: { retryOptions: { attempts: 1 } } }
        : // "v1" does not serve the `-latest` model names.
          { apiKey, apiVersion: 'v1beta', httpOptions: { retryOptions: { attempts: 1 } } },
    );
    return this.client;
  }

  async *stream(request: LLMRequest): AsyncGenerator<LLMEvent, void> {
    const { system, turns } = alternating(request);
    const { model, maxOutputTokens } = this.options;
    let reason: FinishReason = 'stop';
    try {
      const client = await this.connect();
      const stream = await client.models.generateContentStream({
        model,
        contents: turns.map(({ role, content }) => ({
          role: role === 'assistant' ? 'model' : 'user',
          parts: [{ text: content }],
        })),
        config: {
          systemInstruction: system,
          abortSignal: request.signal,
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        },
      });
      for await (const chunk of stream) {
        if (chunk.promptFeedback?.blockReason) {
          reason = 'content_filter';
          break;
        }
        const candidate = chunk.candidates?.[0];
        for (const part of candidate?.content?.parts ?? [])
          if (part.text && !part.thought) yield textDelta(part.text);
        const ending = candidate?.finishReason;
        if (ending && FILTERED.has(ending)) reason = 'content_filter';
        else if (String(ending) === 'MAX_TOKENS') reason = 'length';
        if (reason !== 'stop') break;
      }
    } catch (error) {
      throw llmError(error);
    }
    yield finished(reason);
  }
}
