/** Claude, through Anthropic's Messages API. */
import type AnthropicSdk from '@anthropic-ai/sdk';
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

export type AnthropicEffort = 'low' | 'medium' | 'high' | 'max';

export interface AnthropicBrainOptions {
  model?: string;
  effort?: AnthropicEffort | null;
  maxTokens?: number;
  apiKey?: string;
  /** Your own client, for example with a proxy. */
  client?: { readonly messages: object };
  name?: string;
}

type Client = Pick<AnthropicSdk, 'messages'>;

const sdk = optionalPackage('@anthropic-ai/sdk', () => import('@anthropic-ai/sdk'));

/** Streams Claude's words, without thinking or tool content. */
export class AnthropicBrain implements LLMAdapter {
  readonly name: string;
  private client: Client | undefined;

  constructor(private readonly options: AnthropicBrainOptions = {}) {
    this.name = options.name ?? 'anthropic';
    this.client = options.client as Client | undefined;
  }

  async ready(): Promise<void> {
    await this.connect();
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    const { default: Anthropic } = await sdk();
    this.client ??= new Anthropic({
      // Without a key the client reads ANTHROPIC_API_KEY itself.
      ...(this.options.apiKey === undefined ? {} : { apiKey: this.options.apiKey }),
      maxRetries: 0,
    });
    return this.client;
  }

  async *stream(request: LLMRequest): AsyncGenerator<LLMEvent, void> {
    const { system, turns } = alternating(request);
    const { effort } = this.options;
    let reason: FinishReason = 'stop';
    try {
      const client = await this.connect();
      const stream = await client.messages.create(
        {
          model: this.options.model ?? 'claude-opus-5-5',
          system,
          messages: turns,
          max_tokens: this.options.maxTokens ?? 4096,
          stream: true,
          ...(effort ? { output_config: { effort } } : {}),
        },
        { signal: request.signal },
      );
      for await (const event of stream) {
        if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta' && event.delta.text)
            yield textDelta(event.delta.text);
        } else if (event.type === 'message_delta') {
          if (event.delta.stop_reason === 'refusal') reason = 'refusal';
          else if (event.delta.stop_reason === 'max_tokens') reason = 'length';
        }
      }
    } catch (error) {
      throw llmError(error);
    }
    yield finished(reason);
  }
}
