/** Azure OpenAI chat completions. */
import type { AzureOpenAI } from 'openai';
import {
  finished,
  llmError,
  optionalPackage,
  textDelta,
  type FinishReason,
  type LLMAdapter,
  type LLMEvent,
  type LLMRequest,
} from './types';

type Client = Pick<AzureOpenAI, 'chat'>;

export interface AzureOpenAIBrainOptions {
  endpoint: string;
  deployment: string;
  apiVersion: string;
  /** Give either a key or an Entra token provider. */
  apiKey?: string;
  azureADTokenProvider?: () => Promise<string>;
  /** Your own client, for example with a proxy. */
  client?: { readonly chat: object };
  name?: string;
  maxTokens?: number;
  temperature?: number;
}

const sdk = optionalPackage('openai', () => import('openai'));

function isFiltered(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, error: body } = error as { code?: unknown; error?: unknown };
  const inner = typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : '';
  return code === 'content_filter' || inner === 'content_filter';
}

/** Streams an Azure deployment, with a key or an Entra token. */
export class AzureOpenAIBrain implements LLMAdapter {
  readonly name: string;
  private client: Client | undefined;

  constructor(private readonly options: AzureOpenAIBrainOptions) {
    if (!options.client && Boolean(options.apiKey) === Boolean(options.azureADTokenProvider))
      throw new Error('Supply exactly one of apiKey or azureADTokenProvider');
    this.name = options.name ?? 'azure';
    this.client = options.client as Client | undefined;
  }

  async ready(): Promise<void> {
    await this.connect();
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    const { AzureOpenAI } = await sdk();
    const { endpoint, apiVersion, apiKey, azureADTokenProvider } = this.options;
    this.client ??= new AzureOpenAI({
      endpoint,
      apiVersion,
      maxRetries: 0,
      // Given, although empty: the client would read them from the environment otherwise, and
      // refuse a second key or address.
      baseURL: null,
      apiKey: apiKey ?? '',
      ...(azureADTokenProvider ? { azureADTokenProvider } : {}),
    });
    return this.client;
  }

  async *stream(request: LLMRequest): AsyncGenerator<LLMEvent, void> {
    const { deployment, maxTokens, temperature } = this.options;
    let reason: FinishReason = 'stop';
    try {
      const client = await this.connect();
      const stream = await client.chat.completions.create(
        {
          model: deployment,
          messages: [{ role: 'system', content: request.system }, ...request.messages],
          stream: true,
          ...(maxTokens === undefined ? {} : { max_completion_tokens: maxTokens }),
          ...(temperature === undefined ? {} : { temperature }),
        },
        { signal: request.signal },
      );
      for await (const chunk of stream) {
        const choice = chunk.choices.at(0);
        if (!choice) continue; // notes about the prompt
        // Azure leaves `delta` out of some chunks.
        const content = (choice.delta as { content?: string | null } | undefined)?.content;
        if (content) yield textDelta(content);
        const ending = choice.finish_reason;
        if (!ending) continue;
        if (ending === 'length' || ending === 'content_filter') reason = ending;
        break;
      }
    } catch (error) {
      const failure = llmError(error);
      if (failure.status !== 400 || !isFiltered(error)) throw failure;
      reason = 'content_filter';
    }
    yield finished(reason);
  }
}
