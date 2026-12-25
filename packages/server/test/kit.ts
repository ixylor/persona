/** Shared helpers: a server with scripted providers, a browser's requests and mocked HTTP. */
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished } from 'vitest';
import {
  InMemoryStore,
  loadPersonas,
  parsePersona,
  PersonaServer,
  type BrainContext,
  type Logger,
  type LogFields,
  type LogLevel,
  type OwnedCall,
  type Persona,
  type PersonaServerOptions,
  type ProviderAdapter,
  type ProviderName,
  type Session,
  type SessionEvent,
  type StartResult,
  type TranscriptTurn,
} from '../src/index';
import { pttTextHash } from '../src/brain';
import type { Fetch } from '../src/http';
import { makeMarker } from '../src/marker';
import { attemptKey } from '../src/models';

/** The Python server's own fixtures: persona files work with both. */
export const FIXTURES = fileURLToPath(new URL('../../python/tests/personas', import.meta.url));

export type Data = Record<string, unknown>;

/** The fixture persona, changed. Nested objects are merged. */
export function coach(changes: Data = {}): Persona {
  return parsePersona(merged(loadPersonas(FIXTURES)[0] as unknown as Data, changes));
}

function isData(value: unknown): value is Data {
  return (
    typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
  );
}

export function merged(base: Data, changes: Data): Data {
  const result = { ...base };
  for (const [key, value] of Object.entries(changes)) {
    const before = result[key];
    result[key] = isData(before) && isData(value) ? merged(before, value) : value;
  }
  return result;
}

export class TestClock {
  now = new Date();
  readonly read = (): Date => this.now;
  advance(seconds: number): void {
    this.now = new Date(this.now.getTime() + seconds * 1000);
  }
}

export interface LogEntry {
  level: LogLevel;
  message: string;
  fields: LogFields;
}

export class Logs implements Logger {
  readonly entries: LogEntry[] = [];
  log(level: LogLevel, message: string, fields: LogFields): void {
    this.entries.push({ level, message, fields });
  }
  all(event: string): LogEntry[] {
    return this.entries.filter(({ message }) => message === event);
  }
  has(event: string): boolean {
    return this.all(event).length > 0;
  }
  first(event: string): LogEntry {
    const [entry] = this.all(event);
    if (!entry) throw new Error(`No log entry '${event}' in ${this.names().join(', ')}`);
    return entry;
  }
  names(): string[] {
    return this.entries.map(({ message }) => message);
  }
  get text(): string {
    return JSON.stringify(this.entries);
  }
}

/** A promise that tests settle themselves. */
export class Gate {
  open!: () => void;
  readonly opened = new Promise<void>((resolve) => {
    this.open = resolve;
  });
}

/** Resolves after some milliseconds. */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Never resolves: something that hangs. */
export const never = new Promise<never>(() => undefined);

/** Let everything that is ready run. */
export async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Wait until something is true. */
export async function until(check: () => unknown, what = 'condition'): Promise<void> {
  const deadline = performance.now() + 3000;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Hands out copies, as a store in a database does. */
export class DetachedStore extends InMemoryStore {
  override async create(session: Session): Promise<void> {
    await super.create(structuredClone(session));
  }
  override async get(id: string): Promise<Session | null> {
    return structuredClone(await super.get(id));
  }
  override async update(session: Session): Promise<void> {
    await super.update(structuredClone(session));
  }
  override async appendTurn(id: string, turn: TranscriptTurn): Promise<void> {
    await super.appendTurn(id, structuredClone(turn));
  }
  override async findByProviderSession(id: string): Promise<Session | null> {
    return structuredClone(await super.findByProviderSession(id));
  }
  override async listActive(): Promise<Session[]> {
    return structuredClone(await super.listActive());
  }
}

/** A provider whose behaviour each test scripts, and which records what was asked of it. */
export class Provider implements ProviderAdapter {
  readonly stopped: string[] = [];
  /** Ids of the Tavus calls made. */
  readonly started: string[] = [];
  readonly startedPersonas: Persona[] = [];
  readonly startedSessions: Session[] = [];
  /** Session of each call that is ours. */
  readonly owned = new Map<string, string>();
  /** Attempt of a call, when it is not the newest one. */
  readonly attemptOf = new Map<string, string>();
  readonly latestKey = new Map<string, string | null>();
  /** Fails that many stops. */
  stopFailures = 0;
  stopError: Error = new Error('down');
  /** Fails every stop of these calls. */
  readonly stopErrors = new Map<string, Error>();
  /** Fails every start. */
  startError: Error | null = null;
  /** Fails the next starts, one after the other. */
  readonly startErrors: Error[] = [];
  verifyError: Error | null = null;
  startGate: Gate | null = null;
  stopGate: Gate | null = null;
  filteredListing = false;
  listing: OwnedCall[] | Error = [];
  listings = 0;
  transcript: TranscriptTurn[] | null | Error = null;
  kind: 'failover' | 'config' | 'fatal' = 'failover';
  verified = 0;
  private count = 0;

  constructor(readonly name: ProviderName) {}

  async start(session: Session, persona: Persona): Promise<StartResult> {
    await this.startGate?.opened;
    const error = this.startErrors.shift() ?? this.startError;
    if (error) throw error;
    this.startedPersonas.push(persona);
    this.startedSessions.push(session);
    this.latestKey.set(session.id, attemptKey(session));
    this.count += 1;
    if (this.name === 'anam') return { type: 'anam', session_token: `tok${this.count}` };
    const id = `c${this.count}`;
    this.started.push(id);
    this.owned.set(id, session.id);
    return {
      type: 'tavus',
      conversation_id: id,
      room_url: `https://daily/${id}`,
      meeting_token: 'mt',
    };
  }

  async stop(id: string): Promise<void> {
    await this.stopGate?.opened;
    const error = this.stopErrors.get(id);
    if (error) throw error;
    if (this.stopFailures > 0) {
      this.stopFailures -= 1;
      throw this.stopError;
    }
    this.stopped.push(id);
  }

  async verifyOwner(id: string, sessionId: string): Promise<boolean> {
    return this.owned.get(id) === sessionId;
  }

  async ownedAttempt(id: string, sessionId: string): Promise<string | null> {
    this.verified += 1;
    if (this.verifyError) throw this.verifyError;
    if (this.owned.get(id) !== sessionId) return null;
    return this.attemptOf.get(id) ?? this.latestKey.get(sessionId) ?? null;
  }

  async fetchTranscript(): Promise<TranscriptTurn[] | null> {
    if (this.transcript instanceof Error) throw this.transcript;
    return this.transcript;
  }

  async listActive(): Promise<OwnedCall[]> {
    this.listings += 1;
    if (this.listing instanceof Error) throw this.listing;
    return this.listing;
  }

  classifyError(): 'failover' | 'config' | 'fatal' {
    return this.kind;
  }
}

export interface Answer {
  status: number;
  text: string;
  body: Data;
  headers: Headers;
}

interface Send {
  json?: unknown;
  body?: BodyInit;
  token?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export const BRAIN_SECRET = 'brain-secret';
export const CALLBACK_SECRET = 'callback-secret';
export const ANAM_ID = '3f2b8c1e-0d4a-4c7e-9a51-2b6f0e8d7c19';

/** Ask a server as a browser or provider would. */
export async function send(
  server: PersonaServer,
  method: string,
  path: string,
  { json, body, token, headers = {}, signal }: Send = {},
  remoteAddress?: string,
): Promise<Answer> {
  const response = await server.fetch(
    new Request(`http://test/persona${path}`, {
      method,
      headers: {
        ...(json === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      ...(body === undefined ? {} : { body }),
      ...(signal ? { signal } : {}),
    }),
    { remoteAddress },
  );
  return readAnswer(response);
}

export async function readAnswer(response: Response): Promise<Answer> {
  const text = await response.text();
  let parsed: Data = {};
  try {
    parsed = JSON.parse(text) as Data;
  } catch {
    // Not JSON, such as a stream.
  }
  return { status: response.status, text, body: parsed, headers: response.headers };
}

/** The code of an error answer, in either form. */
export function errorOf({ body }: Answer): unknown {
  return isData(body.detail) ? body.detail.error : body.error;
}

/** Spoken text in a stream of a reply. */
export function spoken(answer: Answer): string {
  return answer.text
    .split('\n\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)) as { choices?: { delta: { content?: string } }[] })
    .map((chunk) => chunk.choices?.[0]?.delta.content ?? '')
    .join('');
}

/** One call as its browser sees it. */
export class Call {
  readonly id: string;
  readonly token: string;
  constructor(
    private readonly harness: Harness,
    readonly grant: Data,
  ) {
    this.id = String(grant.session_id);
    this.token = String(grant.client_token);
  }

  post(route: string, json?: unknown): Promise<Answer> {
    return this.harness.post(`/sessions/${this.id}/${route}`, json, this.token);
  }

  get(): Promise<Answer> {
    return this.harness.send('GET', `/sessions/${this.id}`, { token: this.token });
  }

  /** The session in the server's store. */
  async session(): Promise<Session> {
    const session = await this.harness.server.store.get(this.id);
    if (!session) throw new Error('The session is gone');
    return session;
  }

  failover(from: string, reason = 'stall', more: Data = {}): Promise<Answer> {
    return this.post('failover', { from_provider: from, reason, ...more });
  }

  beat(more: Data = {}): Promise<Answer> {
    return this.post('heartbeat', more);
  }

  register(id = ANAM_ID): Promise<Answer> {
    return this.post('provider-session', { provider: 'anam', provider_session_id: id });
  }

  /** The body a provider sends for the live attempt. */
  async brainBody(text: string, more: Data = {}): Promise<Data> {
    const key = attemptKey(await this.session());
    return {
      model: 'm',
      stream: true,
      messages: [
        { role: 'system', content: `placeholder ${makeMarker(this.id, key)}` },
        { role: 'user', content: text },
      ],
      ...more,
    };
  }

  /** Release the button after these words. */
  async commit(text: string, turnId = 't1'): Promise<void> {
    const { status } = await this.post('turn', {
      action: 'commit',
      turn_id: turnId,
      text_sha256: pttTextHash(text),
    });
    expect(status).toBe(200);
  }

  /** Press the button. */
  hold(turnId: string, seq?: number): Promise<Answer> {
    return this.post('turn', {
      action: 'hold',
      turn_id: turnId,
      ...(seq === undefined ? {} : { seq }),
    });
  }

  /** What Anam sends when it got silence: everything it heard, then its own complaint. */
  async complain(...heard: string[]): Promise<Answer> {
    const body = await this.brainBody('');
    const [system] = body.messages as Data[];
    const complaint = 'Validation feedback:\nPlease return text.\n\nFix the errors and try again';
    const user = [...heard, complaint].map((content) => ({ role: 'user', content }));
    return this.harness.brain({ ...body, messages: [system, ...user] });
  }

  /** Ask for a reply, as the provider does. */
  async ask(text: string, more: Data = {}): Promise<Answer> {
    return this.harness.brain(await this.brainBody(text, more));
  }

  /** {@link ask}, as a request that can be read piece by piece and given up. */
  async open(text: string, more: Data = {}): Promise<OpenReply> {
    const gone = new AbortController();
    const response = await this.harness.server.fetch(
      new Request('http://test/persona/brain/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${BRAIN_SECRET}` },
        body: JSON.stringify(await this.brainBody(text, more)),
        signal: gone.signal,
      }),
    );
    return new OpenReply(response, gone);
  }

  async history(): Promise<{ role: string; text: string; interrupted: boolean }[]> {
    return (await this.session()).history.map(({ role, text, interrupted }) => ({
      role,
      text,
      interrupted,
    }));
  }
}

/** A stream the provider reads step by step. */
export class OpenReply {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  constructor(
    readonly response: Response,
    private readonly gone: AbortController,
  ) {
    this.reader = response.body?.getReader();
  }

  async next(): Promise<string | null> {
    const result = await this.reader?.read();
    return !result || result.done ? null : new TextDecoder().decode(result.value);
  }

  async rest(): Promise<string> {
    let text = '';
    for (let piece = await this.next(); piece !== null; piece = await this.next()) text += piece;
    return text;
  }

  /** The provider closes its connection. */
  leave(): void {
    this.gone.abort();
  }
}

export class Harness {
  constructor(
    readonly server: PersonaServer,
    readonly anam: Provider,
    readonly tavus: Provider,
    readonly clock: TestClock,
    readonly logs: Logs,
    readonly events: [string | null, SessionEvent][],
    readonly turns: TranscriptTurn[],
  ) {}

  send(method: string, path: string, options?: Send): Promise<Answer> {
    return send(this.server, method, path, options);
  }

  post(path: string, json?: unknown, token: string | null = null): Promise<Answer> {
    return this.send('POST', path, { json, token });
  }

  /** Start a call through the SDK's own route. */
  async call(body: Data = {}): Promise<Call> {
    const answer = await this.post('/sessions', { persona: 'coach', ...body });
    expect(answer.status, answer.text).toBe(200);
    return new Call(this, answer.body);
  }

  brain(body: Data, token: string | null = BRAIN_SECRET): Promise<Answer> {
    return this.post('/brain/chat/completions', body, token);
  }

  /** Names of the events so far, after waiting for all callbacks. */
  async eventNames(): Promise<string[]> {
    await this.server.calls.core.hooks.idle();
    return this.events.map(([, event]) => event.name);
  }

  async event(name: string): Promise<SessionEvent> {
    await this.server.calls.core.hooks.idle();
    const found = this.events.find(([, event]) => event.name === name);
    if (!found) throw new Error(`No event '${name}'`);
    return found[1];
  }

  /** Let the work that goes on in the background finish. */
  async idle(): Promise<void> {
    await this.server.calls.core.openWork;
    await this.server.calls.core.hooks.idle();
  }

  sweep(): Promise<void> {
    return this.server.sweep();
  }
}

export async function* sayOk(): AsyncGenerator<string, void> {
  yield 'ok';
}

type BuildOptions = PersonaServerOptions & {
  /** Provider order of the fixture persona. */
  order?: ProviderName[];
  /** Other changes of the fixture persona. */
  persona?: Data;
  /** False leaves the server as it was made. */
  isStarted?: boolean;
};

/** A started server with scripted providers. It is stopped when the test ends. */
export async function build(options: BuildOptions = {}): Promise<Harness> {
  const { order, persona = {}, isStarted = true, ...rest } = options;
  const [anam, tavus] = [new Provider('anam'), new Provider('tavus')];
  const clock = new TestClock();
  const logs = new Logs();
  const events: [string | null, SessionEvent][] = [];
  const turns: TranscriptTurn[] = [];
  const server = new PersonaServer({
    personas: [coach(merged(persona, order ? { failover: { order } } : {}))],
    ...(rest.brains || 'brain' in rest ? {} : { brain: sayOk }),
    publicBaseUrl: 'https://host',
    brainSecret: BRAIN_SECRET,
    tavusCallbackSecret: CALLBACK_SECRET,
    adapters: { anam, tavus },
    clock: clock.read,
    logger: logs,
    onSessionEvent: (sessionId, event) => void events.push([sessionId, event]),
    onTranscript: (_, turn) => void turns.push(turn),
    ...rest,
  });
  server.setTimings({ stopRetryMs: [0, 0, 0] });
  const harness = new Harness(server, anam, tavus, clock, logs, events, turns);
  if (isStarted) {
    await server.start();
    onTestFinished(async () => {
      for (const provider of [anam, tavus]) {
        provider.stopFailures = 0;
        provider.stopErrors.clear();
        provider.stopGate?.open();
      }
      server.setTimings({ shutdownMs: 500, hooksDrainMs: 50, cleanupDeadlineMs: 300 });
      await server.stop();
    });
  }
  return harness;
}

/** A brain that records what it gets and says fixed words. */
export function recordingBrain(...words: string[]): {
  seen: BrainContext[];
  brain: (ctx: BrainContext) => AsyncGenerator<string, void>;
} {
  const seen: BrainContext[] = [];
  return {
    seen,
    async *brain(ctx) {
      seen.push(ctx);
      yield* words;
    },
  };
}

type Reply =
  { status?: number; json?: unknown; text?: string; headers?: Record<string, string> } | Error;
type Responder = Reply | Reply[] | ((call: HttpCall) => Reply | Promise<Reply>);

export interface HttpCall {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
}

/** Answers requests to provider APIs. The newest matching route wins. */
export class MockHttp {
  readonly calls: HttpCall[] = [];
  private readonly routes: { method: string; url: string | RegExp; reply: Responder }[] = [];

  on(method: string, url: string | RegExp, reply: Responder): this {
    this.routes.unshift({ method, url, reply: Array.isArray(reply) ? [...reply] : reply });
    return this;
  }

  readonly fetch: Fetch = async (url, init) => {
    const method = init.method ?? 'GET';
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const call = { method, url, headers: new Headers(init.headers), body };
    this.calls.push(call);
    const route = this.routes.find(
      (candidate) => candidate.method === method && matches(url, candidate.url),
    );
    if (!route) throw new Error(`Unexpected request: ${method} ${url}`);
    let { reply } = route;
    if (typeof reply === 'function') {
      const { signal } = init;
      const answered = Promise.resolve(reply(call));
      const aborted = new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
      reply = await Promise.race([answered, aborted]);
    } else if (Array.isArray(reply)) {
      const next = reply.length > 1 ? reply.shift() : reply[0];
      if (!next) throw new Error('No reply left');
      reply = next;
    }
    if (reply instanceof Error) throw reply;
    const { status = 200, json, text, headers } = reply;
    const content = json === undefined ? (text ?? '') : JSON.stringify(json);
    return new Response([204, 304].includes(status) ? null : content, {
      status,
      ...(headers ? { headers } : {}),
    });
  };

  to(method: string, url: string | RegExp): HttpCall[] {
    return this.calls.filter((call) => call.method === method && matches(call.url, url));
  }
}

function matches(url: string, wanted: string | RegExp): boolean {
  if (wanted instanceof RegExp) return wanted.test(url);
  return url === wanted || url.split('?')[0] === wanted;
}

/** What `fetch` throws when nothing listens at an address. */
export function connectError(): Error {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
  });
}

/** What `fetch` throws when a connection breaks after the request was sent. */
export function readError(): Error {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
  });
}

/** Deliver a webhook as Tavus does, signed with the callback secret. */
export function webhook(
  h: Harness,
  event: unknown,
  options: { signature?: string | null; raw?: string } = {},
): Promise<Answer> {
  const raw = options.raw ?? JSON.stringify(event);
  const signature =
    options.signature === undefined
      ? createHmac('sha256', CALLBACK_SECRET).update(raw).digest('hex')
      : options.signature;
  return h.send('POST', '/webhooks/tavus', {
    body: raw,
    headers: signature === null ? {} : { 'x-tavus-signature': signature },
  });
}

/** A webhook with the transcript of a conversation. */
export const transcriptEvent = (
  turns: [role: string, content: string][],
  more: Data = {},
): Data => ({
  conversation_id: 'c1',
  event_type: 'application.transcription_ready',
  timestamp: '2026-12-01T12:00:00Z',
  properties: { transcript: turns.map(([role, content]) => ({ role, content })) },
  ...more,
});
