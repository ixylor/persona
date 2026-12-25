import { PersonaError } from './errors';
import { browserClock, type Clock } from './timers';
import { PROVIDER_REGISTRY, isProviderName } from './providers';
import type { ProviderName } from './providers';
import type { ServerLine } from './say';
import type { InputMode, TurnRequest } from './turn';

/**
 * Who generates an attempt's replies: `sdk` (the SDK server's brain, which honours the
 * push-to-talk commit gate) or `provider` (an LLM hosted by the avatar provider).
 */
export type BrainMode = 'sdk' | 'provider';
/**
 * What an attempt needs from the user's camera: `off` (never requested or sent),
 * `optional` (used when the user turned it on) or `required` (prepared before connecting).
 */
export type CameraPolicy = 'off' | 'optional' | 'required';
/** Credentials and client settings returned by the server. */
export interface SessionGrant {
  session_id: string;
  persona: string;
  provider: ProviderName;
  attempt: number;
  /** Seconds left before `deadline_at`; the provider session is capped to this. */
  max_session_seconds?: number;
  /** ISO-8601 absolute deadline of the whole session (unchanged across failover). */
  deadline_at?: string;
  /** Providers the server may still fail over to, in its order of preference. */
  remaining: ProviderName[];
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
    /**
     * Provider push-to-talk tuning, e.g. `ptt.anam = {push_to_talk: {...}, hands_free: {...}}`
     * (camelCase Anam `voiceDetectionOptions` ready to send). Unknown keys are ignored.
     */
    ptt?: Record<string, unknown>;
    /**
     * Whether this attempt's avatar greets the user first (only the first successfully
     * created attempt of a session greets). Absent (older servers) means false.
     */
    greeting?: boolean;
    /**
     * Brain of this attempt. Absent (older servers) means `sdk`. With `provider`, push to
     * talk only opens and closes the microphone (see {@link BrainMode}).
     */
    brain_mode?: BrainMode;
    /**
     * Camera policy of this attempt. Absent (older servers) is derived from
     * `camera_to_provider`: true means `optional`, false means `off`.
     */
    camera?: CameraPolicy;
  };
}
/** The brain of a grant's attempt; absent (older servers) means `sdk`. */
export function brainMode(grant: SessionGrant): BrainMode {
  return grant.client_config.brain_mode ?? 'sdk';
}
/** The camera policy of a grant's attempt, derived from `camera_to_provider` when absent. */
export function cameraPolicy(grant: SessionGrant): CameraPolicy {
  return (
    grant.client_config.camera ?? (grant.client_config.camera_to_provider ? 'optional' : 'off')
  );
}
/** How the server answered `/end`: the provider stop was confirmed, or is still pending. */
export type StopState = 'confirmed' | 'pending' | 'unknown';
/** Result of ending a session. `unknown` when the server did not say (beacon, older server). */
export interface EndResult {
  stop: StopState;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Validate a session grant from the SDK server; rejects with `invalid_grant`. */
export function validateGrant(value: unknown): SessionGrant {
  if (
    !isRecord(value) ||
    typeof value.session_id !== 'string' ||
    !value.session_id ||
    typeof value.persona !== 'string' ||
    !value.persona ||
    !isProviderName(value.provider) ||
    !Number.isInteger(value.attempt) ||
    (value.attempt as number) < 1 ||
    !Array.isArray(value.remaining) ||
    !value.remaining.every(isProviderName) ||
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
    credentials.type !== value.provider ||
    !PROVIDER_REGISTRY[value.provider].credentialFields.every(
      (field) => typeof credentials[field] === 'string' && credentials[field].length > 0,
    )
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
    (config.ptt !== undefined && !isRecord(config.ptt)) ||
    (config.greeting !== undefined && typeof config.greeting !== 'boolean') ||
    (config.brain_mode !== undefined &&
      config.brain_mode !== 'sdk' &&
      config.brain_mode !== 'provider') ||
    (config.camera !== undefined &&
      config.camera !== 'off' &&
      config.camera !== 'optional' &&
      config.camera !== 'required')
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
/** Stable error codes the server sends look like identifiers (`budget_exceeded`). */
const SERVER_CODE = /^[a-z][a-z0-9_]{0,63}$/;
/**
 * The server's own error code from an error body (`contracts/error-body.json`), either at
 * the top level (`{error}`) or as FastAPI's `{detail: {error}}`; otherwise a code derived
 * from the HTTP status, so actionable failures (`budget_exceeded`, `deadline_reached`,
 * `session_ended`, …) reach the application unchanged.
 */
function sdkErrorCode(body: unknown): string | undefined {
  const holder = isRecord(body) && isRecord(body.detail) ? body.detail : body;
  const code = isRecord(holder) ? holder.error : undefined;
  return typeof code === 'string' && SERVER_CODE.test(code) ? code : undefined;
}
function errorCode(body: unknown, status?: number): string {
  return (
    sdkErrorCode(body) ??
    (status === 401 ? 'unauthorized' : status === 409 ? 'no_provider_left' : 'server_error')
  );
}
/** Validate a decoded customer body and preserve SDK errors. */
export function validateCustomerGrant(body: unknown, status?: number): SessionGrant {
  const code = sdkErrorCode(body);
  if (code)
    throw new PersonaError(
      code,
      'Customer endpoint could not start the session',
      undefined,
      undefined,
      status,
    );
  const grant = validateGrant(body);
  if (
    !/^ps_[a-f0-9]{26}$/.test(grant.session_id) ||
    !grant.client_token ||
    !/^[A-Za-z0-9_-]{32,}$/.test(grant.client_token) ||
    grant.max_session_seconds === undefined ||
    grant.deadline_at === undefined ||
    !Number.isInteger(grant.client_config.start_timeout_ms) ||
    !Number.isInteger(grant.client_config.media_stall_ms) ||
    grant.client_config.ptt === undefined
  )
    throw new PersonaError('invalid_grant', 'Customer endpoint returned an invalid session grant');
  return grant;
}
/** Parse a customer API's Response or already-decoded body. */
export async function customerGrant(result: unknown): Promise<SessionGrant> {
  let body = result;
  let status: number | undefined;
  if (result instanceof Response) {
    status = result.status;
    try {
      body = await result.json();
    } catch (cause) {
      if (result.ok) {
        throw new PersonaError(
          'invalid_response',
          'Customer endpoint returned invalid JSON',
          undefined,
          cause,
        );
      }
      body = undefined;
    }
    if (!result.ok)
      throw new PersonaError(
        errorCode(body, status),
        `Customer endpoint returned ${status}`,
        undefined,
        undefined,
        status,
      );
  }
  return validateCustomerGrant(body, status);
}
/** Answer of `POST /end`: `{ok: true, stop: "confirmed" | "pending"}`. */
function endResult(value: unknown): EndResult {
  const stop = isRecord(value) ? value.stop : undefined;
  return { stop: stop === 'confirmed' || stop === 'pending' ? stop : 'unknown' };
}
/** What the server answers to a heartbeat; an older server says none of this. */
export interface HeartbeatAnswer {
  /** Present while the server considers the call idle. */
  idle?: { endsInSeconds: number | null };
  /** Words the avatar must say. */
  say: ServerLine[];
  /** When to send the next heartbeat, if not at the usual time. */
  nextMs?: number;
  rejoin?: boolean;
  endingSoon?: number;
}
function heartbeatAnswer(value: unknown): HeartbeatAnswer {
  if (!isRecord(value)) return { say: [] };
  const left = isRecord(value.idle) ? value.idle.ends_in_seconds : undefined;
  const next = value.next_seconds;
  const ending = isRecord(value.ending_soon) ? value.ending_soon.ends_in_seconds : undefined;
  return {
    ...(isRecord(value.idle)
      ? { idle: { endsInSeconds: typeof left === 'number' ? left : null } }
      : {}),
    say: (Array.isArray(value.say) ? value.say : []).filter(
      (line): line is ServerLine =>
        isRecord(line) && typeof line.id === 'string' && typeof line.text === 'string',
    ),
    ...(typeof value.rejoin === 'boolean' ? { rejoin: value.rejoin } : {}),
    ...(typeof ending === 'number' && Number.isFinite(ending) && ending >= 0
      ? { endingSoon: ending }
      : {}),
    ...(typeof next === 'number' && next >= 1 ? { nextMs: next * 1000 } : {}),
  };
}
/** True for the server's answer that it ended the call because nobody spoke. */
export function endedForSilence(error: PersonaError): boolean {
  const body = error.cause;
  const holder = isRecord(body) && isRecord(body.detail) ? body.detail : body;
  return error.status === 410 && isRecord(holder) && holder.reason === 'idle_timeout';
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
    keepalive?: boolean,
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.request(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: requestHeaders(this.headers(), token),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        ...(keepalive ? { keepalive } : {}),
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
      const code = errorCode(error, response.status);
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
    persona?: string,
    metadata?: Record<string, unknown>,
    inputMode?: InputMode,
    signal?: AbortSignal,
  ): Promise<SessionGrant> {
    return validateGrant(
      await this.post(
        '/sessions',
        {
          persona,
          metadata,
          ...(inputMode ? { input_mode: inputMode } : {}),
        },
        signal,
      ),
    );
  }
  async failover(
    sid: string,
    from_provider: string,
    reason: string,
    target?: string,
    signal?: AbortSignal,
    token?: string,
    expectedAttempt?: number,
  ): Promise<SessionGrant> {
    return validateGrant(
      await this.post(
        this.sessionPath(sid, 'failover'),
        { from_provider, reason, target, expected_attempt: expectedAttempt },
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
  /** Say that the browser is there, and for how long nobody has spoken. */
  async heartbeat(
    sid: string,
    signal?: AbortSignal,
    token?: string,
    quietSeconds?: number,
    liveAttempt?: number,
    speaking = false,
    blocked = false,
  ): Promise<HeartbeatAnswer> {
    const body = {
      can_rejoin: true,
      quiet_seconds: quietSeconds,
      live_attempt: liveAttempt,
      ...(speaking ? { speaking } : {}),
      ...(blocked ? { blocked } : {}),
    };
    return heartbeatAnswer(
      await this.post(this.sessionPath(sid, 'heartbeat'), body, signal, token),
    );
  }
  /** Report a line the avatar said, or could not say. */
  say(
    sid: string,
    body: { id: string; text?: string; ok?: boolean },
    token?: string,
  ): Promise<void> {
    return this.post(this.sessionPath(sid, 'say'), body, undefined, token);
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
  /** End the session, with a deadline even if the request does not settle on abort. */
  async end(sid: string, token?: string, clock: Clock = browserClock): Promise<EndResult> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = clock.setTimeout(() => {
        reject(new PersonaError('end_timeout', 'Server end request timed out'));
        abort.abort();
      }, 5000);
    });
    try {
      return endResult(
        await Promise.race([
          this.post(this.sessionPath(sid, 'end'), undefined, abort.signal, token, true),
          deadline,
        ]),
      );
    } finally {
      if (timer !== undefined) clock.clearTimeout(timer);
    }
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
              response.status === 401 ? 'unauthorized' : 'server_error',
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
