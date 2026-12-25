/** The HTTP routes. Paths, bodies, status codes and error codes are those of the Python server. */
import { createHash, timingSafeEqual } from 'node:crypto';
import { TimeoutError, withTimeout } from './async';
import { retainBrainRequest } from './brain';
import type { CallCore } from './calls/core';
import type { Failovers } from './calls/failovers';
import type { Heartbeats } from './calls/heartbeats';
import type { AnamClaims } from './calls/claims';
import type { CallEndings } from './calls/endings';
import type { PushToTalk } from './calls/push-to-talk';
import type { TavusWebhooks } from './calls/webhooks';
import { HttpError, SessionStartError } from './errors';
import { HOOK_TIMEOUT_MS } from './hooks';
import { isSessionId } from './marker';
import { transcriptTurn, type SessionGrant, type Session, type TranscriptTurn } from './models';
import type { InputMode, Persona } from './persona';
import { SUPPORTED_PROVIDERS } from './providers/registry';
import { errorResponse, json } from './responses';
import {
  decimal,
  flag,
  integer,
  isRecord,
  list,
  nullable,
  object,
  oneOf,
  optional,
  required,
  text,
  ValidationIssue,
  withDefault,
  without,
  type Parser,
} from './validate';

/** What the web server knows about a request besides the request itself. */
export interface RequestInfo {
  /** Address of the caller. The framework adapters fill it in. */
  remoteAddress?: string | undefined;
  /** Aborts when the caller has gone. Defaults to the request's signal. */
  signal?: AbortSignal | undefined;
}

/** What `authorize` returned for a start; `null` without an `authorize` option. */
type Auth = Record<string, unknown> | null;

/** The start of a call by the SDK's own route. */
export interface StartRequest {
  persona: string;
  metadata: Record<string, unknown>;
  inputMode: InputMode | null;
  auth: Auth;
  signal: AbortSignal;
}

/** What the routes need from the server. */
export interface RouteServices {
  prefix: string;
  core: CallCore;
  endings: CallEndings;
  heartbeats: Heartbeats;
  failovers: Failovers;
  claims: AnamClaims;
  pushToTalk: PushToTalk;
  webhooks: TavusWebhooks;
  brainSecret: string;
  /** Answer a provider's request; `null` when this server has no brain. */
  answer: ((body: unknown, gone: AbortSignal) => Promise<Response>) | null;
  authorize: ((request: Request, info: RequestInfo) => Promise<Auth> | Auth) | null;
  /** Throw unless the server was started. */
  requireStarted: () => void;
  /** Check what a start request carries; throws {@link SessionStartError}. */
  checkMetadata: (value: unknown) => Record<string, unknown>;
  checkInputMode: (value: unknown) => InputMode | null;
  findPersona: (name: string) => Promise<Persona | null>;
  create: (persona: Persona, request: StartRequest) => Promise<SessionGrant>;
}

const KB = 1024;
const MAX_WEBHOOK_BYTES = 256 * KB;
const MAX_BRAIN_BYTES = 4 * KB * KB;

const mode = oneOf<InputMode>('hands_free', 'push_to_talk');
const turnId = text({ pattern: /^[A-Za-z0-9_-]{1,64}$/ });
const providerName = oneOf(...SUPPORTED_PROVIDERS);
const wire = { wire: true };
const closed = { wire: true, closed: true };

const quiet: Parser<number> = (value, path) => {
  const seconds = decimal({ min: 0 })(value, path);
  if (!Number.isFinite(seconds)) throw new ValidationIssue(path, 'Input should be a finite number');
  return seconds;
};

const heartbeatBody = nullable(
  object(
    'Heartbeat',
    {
      canRejoin: withDefault(flag, false),
      liveAttempt: optional(integer({ min: 1 })),
      speaking: withDefault(flag, false),
      blocked: withDefault(flag, false),
      quietSeconds: optional(quiet),
    },
    wire,
  ),
);

const saidBody = object(
  'Said',
  {
    id: required(text({ pattern: /^[a-z0-9]{1,64}$/ })),
    text: optional(text({ max: 4000 })),
    ok: withDefault(flag, true),
  },
  wire,
);

// Plain names here: they are compared with the call's own order, so an unknown one is a 409.
const failoverBody = object(
  'Failover',
  {
    fromProvider: required(text({ min: 1, max: 64 })),
    reason: required(text()),
    target: optional(text({ min: 1, max: 64 })),
    expectedAttempt: optional(integer({ strict: true })),
  },
  wire,
);

const providerSessionBody = object(
  'ProviderSession',
  {
    provider: required(providerName),
    providerSessionId: required(text({ min: 1, max: 128 })),
  },
  wire,
);

const transcriptBody = object(
  'Turns',
  {
    turns: required(
      list(
        object(
          'Turn',
          {
            role: required(oneOf('user', 'assistant')),
            text: required(text({ max: 4000 })),
            provider: required(providerName),
            interrupted: withDefault(flag, false),
          },
          wire,
        ),
        { max: 50 },
      ),
    ),
  },
  wire,
);

const turnActions = {
  mode: object('Mode', { action: required(oneOf('mode')), mode: required(mode) }, closed),
  commit: object(
    'Commit',
    {
      action: required(oneOf('commit')),
      turnId: required(turnId),
      textSha256: required(text({ pattern: /^[0-9a-f]{64}$/ })),
    },
    closed,
  ),
  cancel: object('Cancel', { action: required(oneOf('cancel')), turnId: required(turnId) }, closed),
  hold: object(
    'Hold',
    {
      action: required(oneOf('hold')),
      turnId: required(turnId),
      seq: optional(integer({ min: 0 })),
    },
    closed,
  ),
};

type TurnAction = {
  [K in keyof typeof turnActions]: ReturnType<(typeof turnActions)[K]>;
}[keyof typeof turnActions];

const turnBody: Parser<TurnAction> = (value, path) => {
  const action = isRecord(value) ? value.action : undefined;
  if (typeof action !== 'string' || !Object.hasOwn(turnActions, action))
    throw new ValidationIssue(path, 'Input should have a known action');
  return turnActions[action as keyof typeof turnActions](value, [...path, action]);
};

/** The path of an invalid field. It may hold names the caller made up: keep plain ones only. */
function invalidField(issue: ValidationIssue): string {
  return ['body', ...issue.path]
    .filter((part) => typeof part === 'number' || /^\w{1,32}$/.test(part))
    .join('.')
    .slice(0, 128);
}

function invalidRequest(issue: ValidationIssue): HttpError {
  return new HttpError(422, {
    error: 'invalid_request',
    message: 'The request is invalid.',
    field: invalidField(issue),
  });
}

function parseBody<T>(parser: Parser<T>, value: unknown): T {
  try {
    if (value === undefined) throw new ValidationIssue([], 'Field required');
    return parser(value, []);
  } catch (error) {
    throw error instanceof ValidationIssue ? invalidRequest(error) : error;
  }
}

/** Read a body, but no more than the route needs. */
async function readBytes(
  request: Request,
  limit: number,
  tooLarge = 'request_too_large',
): Promise<Buffer<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body)
    for await (const chunk of request.body as ReadableStream<Uint8Array>) {
      size += chunk.byteLength;
      if (size > limit) throw new HttpError(413, { error: tooLarge });
      chunks.push(chunk);
    }
  return Buffer.concat(chunks);
}

/** Read JSON; `undefined` for an empty body. */
function parseJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) return undefined;
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
}

/**
 * The JSON body of a browser request. Other content types are refused: another page can send those
 * without asking the browser for permission first.
 */
async function readJson(request: Request, limit: number): Promise<unknown> {
  const bytes = await readBytes(request, limit);
  if (bytes.byteLength === 0) return undefined;
  const type = (request.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase();
  const isJson = type === 'application/json' || /^application\/.+\+json$/.test(type ?? '');
  try {
    // Any text, which no route accepts as its body.
    return isJson ? parseJson(bytes) : 'not JSON';
  } catch {
    throw invalidRequest(new ValidationIssue([], 'JSON decode error'));
  }
}

/** Read and check the JSON body of a browser request. */
export async function readBody<T>(
  request: Request,
  parser: Parser<T>,
  limit = 16 * KB,
): Promise<T> {
  return parseBody(parser, await readJson(request, limit));
}

function bearer(request: Request): string {
  const [, token = ''] = /^bearer +(.*)$/i.exec(request.headers.get('authorization') ?? '') ?? [];
  return token.trim();
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** The stored form of a browser's token. */
export function hashToken(token: string): string {
  return digest(token).toString('hex');
}

function sameSecret(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

function turnToWire(turn: TranscriptTurn): Record<string, unknown> {
  return {
    role: turn.role,
    text: turn.text,
    provider: turn.provider,
    source: turn.source,
    interrupted: turn.interrupted,
    ts: turn.ts.toISOString(),
    provider_meta: turn.providerMeta,
    said_by: turn.saidBy,
  };
}

/** What a browser may read about its own call. */
function sessionToWire(session: Session): Record<string, unknown> {
  return {
    id: session.id,
    persona: session.persona.name,
    status: session.status,
    provider: session.provider,
    attempts: session.attempts.map((attempt) => ({
      provider: attempt.provider,
      provider_session_id: attempt.providerSessionId,
      started_at: attempt.startedAt.toISOString(),
      ended_at: attempt.endedAt?.toISOString() ?? null,
      end_reason: attempt.endReason,
    })),
    history: session.history.map(turnToWire),
    // What `authorize` returned stays on the server.
    metadata: without(session.metadata, 'auth'),
    created_at: session.createdAt.toISOString(),
    last_heartbeat_at: session.lastHeartbeatAt.toISOString(),
  };
}

interface Call {
  request: Request;
  info: RequestInfo;
  /** Session id in the path. */
  sessionId: string;
}

interface Route {
  method: 'GET' | 'POST';
  path: RegExp;
  handle: (call: Call) => Promise<Response>;
}

export class Routes {
  private readonly routes: readonly Route[];

  constructor(private readonly services: RouteServices) {
    const session = (name: string): RegExp => new RegExp(`^/sessions/([^/]+)/${name}$`);
    this.routes = [
      { method: 'GET', path: /^\/health$/, handle: () => Promise.resolve(json({ ok: true })) },
      { method: 'POST', path: /^\/sessions$/, handle: (call) => this.create(call) },
      { method: 'GET', path: /^\/sessions\/([^/]+)$/, handle: (call) => this.read(call) },
      { method: 'POST', path: session('heartbeat'), handle: (call) => this.heartbeat(call) },
      { method: 'POST', path: session('say'), handle: (call) => this.said(call) },
      { method: 'POST', path: session('failover'), handle: (call) => this.failover(call) },
      {
        method: 'POST',
        path: session('provider-session'),
        handle: (call) => this.providerSession(call),
      },
      { method: 'POST', path: session('transcript'), handle: (call) => this.transcript(call) },
      { method: 'POST', path: session('turn'), handle: (call) => this.turn(call) },
      { method: 'POST', path: session('end'), handle: (call) => this.end(call) },
      {
        method: 'POST',
        // Providers build this address differently from the base URL they are given.
        path: /^\/brain\/(v1\/){0,2}chat\/completions$/,
        handle: (call) => this.brain(call),
      },
      { method: 'POST', path: /^\/webhooks\/tavus$/, handle: (call) => this.webhook(call) },
    ];
  }

  /** The path below the mount prefix, or `null` when the request is not for the SDK. */
  pathOf(request: Request): string | null {
    const { pathname } = new URL(request.url);
    const { prefix } = this.services;
    return pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) : null;
  }

  /** Answer a request. Never throws. */
  async handle(request: Request, info: RequestInfo): Promise<Response> {
    const path = this.pathOf(request);
    const matching = this.routes.filter((route) => path !== null && route.path.test(path));
    const route = matching.find(({ method }) => method === request.method);
    if (path === null || !matching.length) return errorResponse(new HttpError(404, 'Not Found'));
    if (!route) {
      const refused = errorResponse(new HttpError(405, 'Method Not Allowed'));
      refused.headers.set('allow', matching.map(({ method }) => method).join(', '));
      return refused;
    }
    try {
      const sessionId = decoded(route.path.exec(path)?.[1] ?? '');
      return await route.handle({ request, info, sessionId });
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error);
      if (error instanceof Response) return error;
      this.services.core.logFailure('request.failed', error);
      return new Response('Internal Server Error', { status: 500 });
    }
  }

  private async create({ request, info }: Call): Promise<Response> {
    const { services } = this;
    const bytes = await readJson(request, 64 * KB);
    const body = this.startBody(bytes);
    let auth: Auth = {};
    const gone = info.signal ?? request.signal;
    try {
      services.requireStarted();
      if (services.authorize) {
        // The body was read above: give the application a request it can read again.
        const copy = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: JSON.stringify(bytes),
          signal: gone,
        });
        const { authorize } = services;
        auth = await withTimeout(
          Promise.resolve().then(() => authorize(copy, info)),
          HOOK_TIMEOUT_MS,
        );
      }
    } catch (error) {
      if (error instanceof SessionStartError) return json(error, error.httpStatus);
      if (!(error instanceof TimeoutError)) throw error;
      services.core.logFailure('security.authorize_timeout', error);
      return json({ error: 'authorize_timeout' }, 503);
    }
    if (!isRecord(auth)) throw new HttpError(401, { error: 'unauthorized' });
    if (body.persona === null) return json({ error: 'persona_required' }, 422);
    let persona: Persona | null;
    try {
      persona = await services.findPersona(body.persona);
    } catch (error) {
      if (error instanceof SessionStartError) return json(error, error.httpStatus);
      services.core.logFailure('persona.loader.failed', error);
      return json({ error: 'persona_unavailable' }, 503);
    }
    if (!persona) throw new HttpError(404, { error: 'persona_not_found' });
    try {
      const grant = await services.create(persona, {
        ...body,
        persona: body.persona,
        auth: services.authorize ? auth : null,
        signal: gone,
      });
      return json(grant);
    } catch (error) {
      if (gone.aborted) return json({ error: 'client_disconnected' }, 499);
      if (!(error instanceof SessionStartError)) throw error;
      if (error.code === 'providers_failed') throw new HttpError(error.httpStatus, error.toJSON());
      return json(error, error.httpStatus);
    }
  }

  private startBody(body: unknown): Pick<StartRequest, 'metadata' | 'inputMode'> & {
    persona: string | null;
  } {
    const { checkMetadata, checkInputMode } = this.services;
    const refuse = (field: string, message: string): never => {
      throw new SessionStartError('invalid_session_input', message, { field });
    };
    if (body === undefined) throw invalidRequest(new ValidationIssue([], 'Field required'));
    try {
      if (!isRecord(body) || Buffer.isBuffer(body))
        return refuse('body', 'Expected a JSON object.');
      const { persona = null, metadata, input_mode: inputMode, ...others } = body;
      if (Object.keys(others).length) refuse('body', 'Unknown session field.');
      const checked = { metadata: checkMetadata(metadata), inputMode: checkInputMode(inputMode) };
      if (persona !== null && (typeof persona !== 'string' || !/^[a-z0-9-]+$/.test(persona)))
        return refuse('persona', 'Expected a registered persona name.');
      return { persona, ...checked };
    } catch (error) {
      if (!(error instanceof SessionStartError)) throw error;
      throw new HttpError(error.httpStatus, error.toJSON());
    }
  }

  /** The session of a request, if it carries the session's own token. */
  private async authorized(sessionId: string, token: string): Promise<Session> {
    // A malformed id is refused before anything is locked or looked up.
    if (!isSessionId(sessionId)) throw new HttpError(404, { error: 'session_not_found' });
    if (!token) throw new HttpError(401, { error: 'unauthorized' });
    const { core } = this.services;
    const session = await core.store.get(sessionId);
    if (!session) throw new HttpError(404, { error: 'session_not_found' });
    const expected = session.clientTokenHash;
    if (expected === null || !sameSecret(hashToken(token), expected)) {
      core.log('warn', 'security.client_token.rejected', session);
      throw new HttpError(401, { error: 'unauthorized' });
    }
    return session;
  }

  private async read({ request, sessionId }: Call): Promise<Response> {
    return json(sessionToWire(await this.authorized(sessionId, bearer(request))));
  }

  private async heartbeat({ request, sessionId }: Call): Promise<Response> {
    const body = parseBody(heartbeatBody, (await readJson(request, 16 * KB)) ?? null);
    await this.authorized(sessionId, bearer(request));
    return json(await this.services.heartbeats.beat(sessionId, body));
  }

  private async said({ request, sessionId }: Call): Promise<Response> {
    const body = await readBody(request, saidBody);
    await this.authorized(sessionId, bearer(request));
    await this.services.heartbeats.said(sessionId, body);
    return json({ ok: true });
  }

  private async failover({ request, sessionId }: Call): Promise<Response> {
    const body = await readBody(request, failoverBody, 64 * KB);
    const token = bearer(request);
    await this.authorized(sessionId, token);
    return json(await this.services.failovers.failover(sessionId, body, token));
  }

  private async providerSession({ request, sessionId }: Call): Promise<Response> {
    const body = await readBody(request, providerSessionBody);
    await this.authorized(sessionId, bearer(request));
    // The server knows Tavus ids from the start and never takes them from a browser.
    if (body.provider !== 'anam') throw new HttpError(409, { error: 'not_accepted' });
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(body.providerSessionId))
      throw new HttpError(422, { error: 'invalid_provider_session_id' });
    await this.services.claims.report(sessionId, body.providerSessionId);
    return json({ ok: true });
  }

  private async transcript({ request, sessionId }: Call): Promise<Response> {
    const { turns } = await readBody(request, transcriptBody, 3 * KB * KB);
    await this.authorized(sessionId, bearer(request));
    const { core } = this.services;
    await core.live(sessionId);
    for (const turn of turns)
      await core.store.appendTurn(sessionId, transcriptTurn({ ...turn, source: 'client' }));
    return json({ ok: true });
  }

  private async turn({ request, sessionId }: Call): Promise<Response> {
    const body = await readBody(request, turnBody);
    await this.authorized(sessionId, bearer(request));
    const { pushToTalk } = this.services;
    const applied = await pushToTalk.change(sessionId, (session) => {
      if ('mode' in body) pushToTalk.setMode(session, body.mode);
      else if ('textSha256' in body) pushToTalk.commit(session, body.turnId, body.textSha256);
      else if ('seq' in body) return pushToTalk.hold(session, body.turnId, body.seq);
      else pushToTalk.cancel(session, body.turnId);
      return true;
    });
    return json({ ok: true, mode: applied });
  }

  private async end({ request, sessionId }: Call): Promise<Response> {
    // A page that closes can only send a beacon, which has no headers: the token may also be in
    // the body, as JSON whatever the content type says.
    const token = bearer(request) || (await bodyToken(request));
    await this.authorized(sessionId, token);
    const stop = await this.services.endings.endById(sessionId);
    if (stop === null) throw new HttpError(404, { error: 'session_not_found' });
    return json({ ok: true, stop });
  }

  private async brain({ request, info }: Call): Promise<Response> {
    const { brainSecret, answer } = this.services;
    if (!brainSecret || !sameSecret(bearer(request), brainSecret))
      throw new HttpError(401, { error: 'unauthorized' });
    if (!answer) throw new HttpError(403, { error: 'provider_brain' });
    const bytes = await readBytes(request, MAX_BRAIN_BYTES);
    let body: unknown;
    try {
      body = parseJson(bytes);
    } catch {
      body = undefined;
    }
    if (info.signal) return answer(body, info.signal);
    const response = await answer(body, request.signal);
    return retainBrainRequest(response, request);
  }

  private async webhook({ request }: Call): Promise<Response> {
    const { webhooks } = this.services;
    if (!webhooks.isEnabled) throw new HttpError(404, { error: 'not_found' });
    const raw = await readBytes(request, MAX_WEBHOOK_BYTES, 'webhook_too_large');
    await webhooks.receive(raw, request.headers.get('x-tavus-signature'));
    return json({ ok: true });
  }
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return '';
  }
}

async function bodyToken(request: Request): Promise<string> {
  const bytes = await readBytes(request, 16 * KB);
  try {
    const body = parseJson(bytes);
    return isRecord(body) && typeof body.client_token === 'string' ? body.client_token : '';
  } catch {
    return '';
  }
}
