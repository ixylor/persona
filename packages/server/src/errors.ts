/** Errors an application can return from its own start endpoint. */
import type { ProviderName } from './persona';

interface StartErrorOptions {
  provider?: ProviderName | null;
  field?: string | null;
  httpStatus?: number;
  details?: Record<string, string>[] | null;
}

/** A call could not be started. `toJSON()` is a body that is safe to send to the browser. */
export class SessionStartError extends Error {
  override readonly name: string = 'SessionStartError';
  /** Stable code, for example `budget_exceeded`. */
  readonly code: string;
  readonly provider: ProviderName | null;
  /** The setting that caused it, for example `providers.anam.voice_id`. */
  readonly field: string | null;
  /** HTTP status to answer with. */
  readonly httpStatus: number;
  readonly details: Record<string, string>[] | null;

  constructor(code: string, message: string, options: StartErrorOptions = {}) {
    super(message);
    this.code = code;
    this.provider = options.provider ?? null;
    this.field = options.field ?? null;
    this.httpStatus = options.httpStatus ?? 422;
    this.details = options.details ?? null;
  }

  /** The error body the browser package understands, without user or provider data. */
  toJSON(): Record<string, unknown> {
    return {
      error: this.code.slice(0, 64),
      message: this.message.slice(0, 256),
      ...(this.provider === null ? {} : { provider: this.provider }),
      ...(this.field === null ? {} : { field: this.field.slice(0, 128) }),
      ...(this.details === null
        ? {}
        : {
            details: this.details.slice(0, 5).map((item) =>
              Object.fromEntries(
                Object.entries(item)
                  .slice(0, 4)
                  .map(([key, value]) => [key.slice(0, 32), value.slice(0, 128)]),
              ),
            ),
          }),
    };
  }
}

/** A persona is invalid or does not fit the server's configuration. */
export class PersonaConfigError extends SessionStartError {
  override readonly name = 'PersonaConfigError';
  constructor(field: string, message: string, provider: ProviderName | null = null) {
    super('invalid_persona', message, { field, provider });
  }
}

/** Too little of the call's time is left to start another provider. */
export class DeadlineReachedError extends SessionStartError {
  override readonly name = 'DeadlineReachedError';
  constructor() {
    super('deadline_reached', 'The session deadline is too close.', { httpStatus: 409 });
  }
}

/** Settings of the server, or a persona file, are invalid. */
export class ConfigError extends Error {
  override readonly name: string = 'ConfigError';
}

/**
 * Answer a request with this status and `{"detail": detail}`. Throw it from `authorize` to refuse
 * a call with your own code.
 */
export class HttpError extends Error {
  override readonly name = 'HttpError';
  constructor(
    readonly status: number,
    readonly detail: Record<string, unknown> | string,
  ) {
    super(typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
}

export function capitalized(provider: string): string {
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function unauthorizedError(provider: ProviderName): SessionStartError {
  return new SessionStartError(
    `${provider}_unauthorized`,
    `${capitalized(provider)} rejected the configured API key.`,
    { provider, field: `${provider.toUpperCase()}_API_KEY` },
  );
}

/**
 * The configuration error behind a definite answer of a provider, else `null`.
 *
 * 401 and 403 mean the API key is invalid or lacks access, 404 a missing resource and other 4xx
 * an invalid one. Timeouts, 408, 429 and 5xx only say that the provider is not available now.
 */
export function definiteRejection(
  provider: ProviderName,
  status: number,
  resource: string,
  field: string,
): SessionStartError | null {
  if (status === 401 || status === 403) return unauthorizedError(provider);
  if (status === 404)
    return new SessionStartError(
      `${provider}_${resource}_not_found`,
      `The configured ${resource} was not found.`,
      { provider, field },
    );
  if (status >= 400 && status < 500 && status !== 408 && status !== 429)
    return new SessionStartError(
      `${provider}_${resource}_invalid`,
      `${capitalized(provider)} rejected the configured ${resource}.`,
      { provider, field },
    );
  return null;
}
