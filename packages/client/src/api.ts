import { PersonaError } from './errors';
import type { InputMode, TurnRequest } from './turn';

/** Credentials and client settings returned by the server. */
export interface SessionGrant {
  session_id: string;
  persona: string;
  provider: 'anam' | 'tavus';
  attempt: number;
  /** Seconds left before `deadline_at`; the provider session is capped to this. */
  max_session_seconds?: number;
  /** ISO-8601 absolute deadline of the whole session (unchanged across failover). */
  deadline_at?: string;
  remaining: Array<'anam' | 'tavus'>;
  /**
   * Per-session bearer capability for every session-scoped route. Kept in memory only and
   * never logged. Optional for servers that predate it; when present it is non-empty.
   */
  client_token?: string;
  credentials:
    | { type: 'anam'; session_token: string }
    | { type: 'tavus'; conversation_id: string; room_url: string; meeting_token: string };
  client_config: {
    start_timeout_ms: number;
    media_stall_ms: number;
    input_mode: 'hands_free' | 'push_to_talk';
    camera_to_provider: boolean;
    max_session_seconds?: number;
    ptt?: Record<string, unknown>;
  };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isProvider(value: unknown): value is 'anam' | 'tavus' {
  return value === 'anam' || value === 'tavus';
}
function validateGrant(value: unknown): SessionGrant {
  if (
    !isRecord(value) ||
    typeof value.session_id !== 'string' ||
    !value.session_id ||
    typeof value.persona !== 'string' ||
    !value.persona ||
    !isProvider(value.provider) ||
    !Number.isInteger(value.attempt) ||
    (value.attempt as number) < 1 ||
    !Array.isArray(value.remaining) ||
    !value.remaining.every(isProvider) ||
    !isRecord(value.credentials) ||
    !isRecord(value.client_config) ||
    (value.max_session_seconds !== undefined &&
      (!Number.isInteger(value.max_session_seconds) ||
        (value.max_session_seconds as number) < 0)) ||
    (value.deadline_at !== undefined &&
      (typeof value.deadline_at !== 'string' || Number.isNaN(Date.parse(value.deadline_at)))) ||
    (value.client_token !== undefined &&
      (typeof value.client_token !== 'string' || !value.client_token))
  )
    throw new PersonaError('invalid_grant', 'Server returned an invalid session grant');
  const credentials = value.credentials;
  if (
    value.provider === 'anam'
      ? credentials.type !== 'anam' || typeof credentials.session_token !== 'string'
      : credentials.type !== 'tavus' ||
        typeof credentials.conversation_id !== 'string' ||
        typeof credentials.room_url !== 'string' ||
        typeof credentials.meeting_token !== 'string'
  )
    throw new PersonaError('invalid_grant', 'Server returned invalid provider credentials');
  const config = value.client_config;
  if (
    typeof config.start_timeout_ms !== 'number' ||
    !Number.isFinite(config.start_timeout_ms) ||
    config.start_timeout_ms <= 0 ||
    typeof config.media_stall_ms !== 'number' ||
    !Number.isFinite(config.media_stall_ms) ||
    config.media_stall_ms <= 0 ||
    (config.input_mode !== 'hands_free' && config.input_mode !== 'push_to_talk') ||
    typeof config.camera_to_provider !== 'boolean' ||
    (config.max_session_seconds !== undefined &&
      (typeof config.max_session_seconds !== 'number' ||
        !Number.isFinite(config.max_session_seconds) ||
        config.max_session_seconds <= 0)) ||
    (config.ptt !== undefined && !isRecord(config.ptt))
  )
    throw new PersonaError('invalid_grant', 'Server returned invalid client settings');
  return value as unknown as SessionGrant;
}
/**
 * Request headers: the application's headers, then JSON content type and, for session routes,
 * the session capability. `Headers` compares names case-insensitively, so an application
 * `authorization` header is replaced, never merged into `Bearer app, Bearer session`.
 */
function requestHeaders(app: Record<string, string>, token: string | undefined): Headers {
  const headers = new Headers(app);
  headers.set('Content-Type', 'application/json');
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return headers;
}
/** Answer of `POST /turn`: the input mode the server applied. */
function turnMode(value: unknown): InputMode {
  if (
    !isRecord(value) ||
    value.ok !== true ||
    (value.mode !== 'hands_free' && value.mode !== 'push_to_talk')
  )
    throw new PersonaError('invalid_response', 'Server returned an invalid turn answer');
  return value.mode;
}
/** Thin typed wrapper over the SDK server routes. Session routes carry the client token. */
export class Api {
  constructor(
    private readonly baseUrl: string,
    private readonly request: typeof fetch,
    private readonly headers: () => Record<string, string>,
  ) {}
  private async post<T>(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    token?: string,
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.request(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: requestHeaders(this.headers(), token),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (cause) {
      throw new PersonaError('network_error', 'Server request failed', undefined, cause);
    }
    if (!response.ok) {
      let error: unknown;
      try {
        error = await response.json();
      } catch {
        error = undefined;
      }
      const detail = isRecord(error) && isRecord(error.detail) ? error.detail : undefined;
      const code =
        detail?.error === 'deadline_reached'
          ? 'deadline_reached'
          : response.status === 401
            ? 'unauthorized'
            : response.status === 429 && detail?.error === 'budget_exceeded'
              ? 'budget_exceeded'
              : response.status === 409
                ? 'no_provider_left'
                : 'server_error';
      throw new PersonaError(
        code,
        `Server returned ${response.status}`,
        undefined,
        error,
        response.status,
      );
    }
    if (response.status === 204) return undefined as T;
    try {
      return (await response.json()) as T;
    } catch (cause) {
      if (
        path.endsWith('/end') ||
        path.endsWith('/provider-session') ||
        path.endsWith('/heartbeat')
      )
        return undefined as T;
      throw new PersonaError('invalid_response', 'Server returned invalid JSON', undefined, cause);
    }
  }
  private sessionPath(sid: string, route: string): string {
    return `/sessions/${encodeURIComponent(sid)}/${route}`;
  }
  /** Create a session; `inputMode` (when given) applies before the provider starts. */
  async create(
    persona: string,
    metadata?: Record<string, unknown>,
    inputMode?: InputMode,
  ): Promise<SessionGrant> {
    return validateGrant(
      await this.post('/sessions', {
        persona,
        metadata,
        ...(inputMode ? { input_mode: inputMode } : {}),
      }),
    );
  }
  async failover(
    sid: string,
    from_provider: string,
    reason: string,
    target?: string,
    signal?: AbortSignal,
    token?: string,
  ): Promise<SessionGrant> {
    return validateGrant(
      await this.post(
        this.sessionPath(sid, 'failover'),
        { from_provider, reason, target },
        signal,
        token,
      ),
    );
  }
  providerSession(
    sid: string,
    provider: string,
    provider_session_id: string,
    token?: string,
  ): Promise<void> {
    return this.post(
      this.sessionPath(sid, 'provider-session'),
      { provider, provider_session_id },
      undefined,
      token,
    );
  }
  heartbeat(sid: string, signal?: AbortSignal, token?: string): Promise<void> {
    return this.post(this.sessionPath(sid, 'heartbeat'), undefined, signal, token);
  }
  /**
   * Push-to-talk control: set the input mode, commit a finished turn's text hash or withdraw
   * a commit. Resolves with the input mode the server applied (validated).
   */
  async turn(
    sid: string,
    body: TurnRequest,
    signal?: AbortSignal,
    token?: string,
  ): Promise<InputMode> {
    return turnMode(await this.post(this.sessionPath(sid, 'turn'), body, signal, token));
  }
  end(sid: string, token?: string, signal?: AbortSignal): Promise<void> {
    return this.post(this.sessionPath(sid, 'end'), undefined, signal, token);
  }
  /**
   * Page-close cleanup. `sendBeacon` with a text/plain body avoids a CORS preflight; the
   * server parses the JSON body regardless of content type. When the browser refuses the
   * beacon (returns false or throws), fall back to a keepalive fetch carrying the token.
   */
  beacon(sid: string, token?: string): Promise<void> {
    const url = `${this.baseUrl}${this.sessionPath(sid, 'end')}`;
    const body = JSON.stringify(token ? { client_token: token } : {});
    let queued = false;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function')
        queued = navigator.sendBeacon(url, new Blob([body], { type: 'text/plain;charset=UTF-8' }));
    } catch {
      queued = false; // refused by the browser: use the keepalive request below
    }
    if (queued) return Promise.resolve();
    const failed = (cause: unknown): PersonaError =>
      new PersonaError('network_error', 'End request failed', undefined, cause);
    try {
      // Issued synchronously: a microtask may never run once the page is being unloaded.
      return this.request(url, {
        method: 'POST',
        keepalive: true,
        headers: requestHeaders(this.headers(), token),
        body,
      }).then(
        (response) => {
          // A refused fallback must surface: the server never learned that the call ended.
          if (!response.ok)
            throw new PersonaError(
              'server_error',
              `Server returned ${response.status}`,
              undefined,
              undefined,
              response.status,
            );
        },
        (cause: unknown) => {
          throw failed(cause);
        },
      );
    } catch (cause) {
      return Promise.reject(failed(cause));
    }
  }
}
