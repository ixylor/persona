/** Requests to provider APIs, with errors that say whether the provider may have acted. */
import { CancelledError, TimeoutError } from './async';

/** The part of `fetch` the SDK uses. Replace it in tests or to add a proxy. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const REQUEST_TIMEOUT_MS = 10_000;

/** A provider could not be reached or answered with something unusable. */
export class ProviderError extends Error {
  override readonly name: string = 'ProviderError';
}

/** The provider answered with an error status. */
export class HttpStatusError extends ProviderError {
  override readonly name = 'HttpStatusError';
  constructor(
    message: string,
    readonly method: string,
    readonly url: string,
    readonly response: ProviderResponse,
  ) {
    super(message);
  }

  get status(): number {
    return this.response.status;
  }
}

/** The provider did not answer. */
export class HttpNetworkError extends ProviderError {
  override readonly name: string = 'HttpNetworkError';
  constructor(
    message: string,
    /** False when the request certainly never reached the provider. */
    readonly dispatched: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The provider did not answer in time. */
export class HttpTimeoutError extends HttpNetworkError {
  override readonly name = 'HttpTimeoutError';
}

/** The provider answered with something that cannot be used. */
export class InvalidResponseError extends ProviderError {
  override readonly name = 'InvalidResponseError';
}

/** True for failures that say nothing about the configuration: try again, or elsewhere. */
export function isUnavailable(error: unknown): boolean {
  return error instanceof ProviderError || error instanceof TimeoutError;
}

/** A provider's complete answer. */
export class ProviderResponse {
  constructor(
    readonly method: string,
    readonly url: string,
    readonly status: number,
    readonly headers: Headers,
    readonly text: string,
  ) {}

  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  json(): unknown {
    try {
      return JSON.parse(this.text);
    } catch {
      throw new InvalidResponseError(`${this.method} provider request returned invalid JSON`);
    }
  }

  /** Throw unless the provider accepted the request. */
  check(): this {
    if (!this.ok)
      throw new HttpStatusError(
        `${this.method} provider request failed with HTTP ${this.status}`,
        this.method,
        this.url,
        this,
      );
    return this;
  }
}

interface RequestOptions {
  headers?: Record<string, string>;
  query?: Record<string, string | number>;
  body?: unknown;
  signal?: AbortSignal;
}

/** Codes of failures before a request was sent. */
const NOT_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function causeCode(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  const code = (cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : '';
}

/** Sends requests to one provider. Redirects are answers here, never followed. */
export class HttpClient {
  constructor(
    private readonly fetch: Fetch = (url, init) => globalThis.fetch(url, init),
    private readonly timeoutMs = REQUEST_TIMEOUT_MS,
  ) {}

  async request(
    method: string,
    address: string,
    options: RequestOptions = {},
  ): Promise<ProviderResponse> {
    const url = new URL(address);
    for (const [key, value] of Object.entries(options.query ?? {}))
      url.searchParams.set(key, String(value));
    const init = this.init(method, options);
    const timeout = new AbortController();
    const timer = setTimeout(() => {
      timeout.abort();
    }, this.timeoutMs);
    const signals = options.signal ? [timeout.signal, options.signal] : [timeout.signal];
    try {
      const response = await this.fetch(url.href, { ...init, signal: AbortSignal.any(signals) });
      return new ProviderResponse(
        method,
        url.href,
        response.status,
        response.headers,
        await response.text(),
      );
    } catch (error) {
      if (options.signal?.aborted) throw new CancelledError();
      // The original message can hold headers or addresses with secrets: keep it as cause only.
      const code = causeCode(error);
      if (timeout.signal.aborted || code.includes('TIMEOUT'))
        throw new HttpTimeoutError(`${method} provider request timed out`, !NOT_SENT.has(code), {
          cause: error,
        });
      if (error instanceof ProviderError) throw error;
      throw new HttpNetworkError(`${method} provider request failed`, !NOT_SENT.has(code), {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  get(address: string, options?: RequestOptions): Promise<ProviderResponse> {
    return this.request('GET', address, options);
  }

  post(address: string, options?: RequestOptions): Promise<ProviderResponse> {
    return this.request('POST', address, options);
  }

  private init(method: string, options: RequestOptions): RequestInit {
    let headers: Headers;
    try {
      headers = new Headers(options.headers);
    } catch {
      // Its message would repeat the key.
      throw new HttpNetworkError(`${method} provider request has invalid headers`, false);
    }
    const init: RequestInit = { method, headers, redirect: 'manual' };
    if (options.body !== undefined) {
      headers.set('content-type', 'application/json');
      init.body = JSON.stringify(options.body);
    }
    return init;
  }
}

/**
 * The address of a provider resource. An id is opaque and never read as a path: URLs drop the
 * segments `.` and `..` even when they are encoded, so those are encoded twice and simply not found.
 */
export function resourceUrl(base: string, identifier: string): string {
  if (/^\.\.?$/.test(identifier)) return `${base}/${identifier.replaceAll('.', '%252E')}`;
  const segment = encodeURIComponent(identifier).replace(
    /[!'()*]/g,
    (letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${base}/${segment}`;
}
