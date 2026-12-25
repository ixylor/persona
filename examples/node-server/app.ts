/** Persona server for the demo page, with stand-ins for the providers or with real ones. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import {
  HttpError,
  PersonaServer,
  type Env,
  type PersonaServerOptions,
} from '@ixylor/persona-server';
import { toNodeHandler } from '@ixylor/persona-server/node';
import { FakeProviderAdapter, placeholder } from '@ixylor/persona-server/testing';
import { getBrain } from './brains';

export const PERSONAS = fileURLToPath(new URL('./personas', import.meta.url));
const REQUIRED_REAL = [
  'ANAM_API_KEY',
  'TAVUS_API_KEY',
  'TAVUS_PAL_ID',
  'PERSONA_BRAIN_SECRET',
  'PERSONA_TAVUS_CALLBACK_SECRET',
  'PERSONA_PUBLIC_BASE_URL',
  'ANAM_LLM_ID',
  'PERSONA_DEMO_ACCESS_KEY',
];
/** Fixed secret of fake mode only: there is no provider, nothing is paid, nothing is protected. */
const FAKE_BRAIN_SECRET = 'fake-brain-secret';
const ACCESS_HEADER = 'x-demo-access-key';
const MODE_HEADER = 'x-demo-expected-mode';
const SESSIONS_PER_WINDOW = 5;
const WINDOW_MS = 60_000;
const PAGE = 'http://localhost:3000';

/** Limits how many calls one address may start in a sliding window, in this process. */
export class RateLimit {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at <= this.windowMs);
    const isAllowed = recent.length < this.limit;
    if (isAllowed) recent.push(now);
    this.hits.set(key, recent);
    return isAllowed;
  }
}

/** Compare in constant time, whatever the lengths. */
function isSame(given: string, wanted: string): boolean {
  const digest = (text: string): Buffer => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(given), digest(wanted));
}

/** The spoken text in a stream of OpenAI-style chunks. */
function textOf(stream: string): string {
  return stream
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => {
      const chunk = JSON.parse(line.slice(6)) as {
        choices?: { delta?: { content?: string } }[];
      };
      return chunk.choices?.[0]?.delta?.content ?? '';
    })
    .join('');
}

const allowPage: RequestHandler = (request, response, next) => {
  response.vary('Origin');
  if (request.headers.origin !== PAGE) {
    next();
    return;
  }
  response.set({
    'access-control-allow-origin': PAGE,
    'access-control-allow-methods': 'GET, POST',
    'access-control-allow-headers':
      'authorization, content-type, x-demo-access-key, x-demo-expected-mode',
  });
  if (request.method === 'OPTIONS') response.sendStatus(204);
  else next();
};

/** Say what is wrong without repeating what was sent. */
const refuse: ErrorRequestHandler = (error: { status?: unknown }, _request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  const status = typeof error.status === 'number' ? error.status : 500;
  response.status(status).json({ error: status < 500 ? 'invalid_request' : 'internal_error' });
};

/** Make the application from its environment. `overrides` are for tests. */
export function createApp(
  env: Env = process.env,
  overrides: PersonaServerOptions = {},
): { app: Express; server: PersonaServer } {
  const mode = env.PERSONA_MODE ?? 'real';
  if (mode !== 'fake' && mode !== 'real') throw new Error('PERSONA_MODE must be fake or real');
  const accessKey = env.PERSONA_DEMO_ACCESS_KEY ?? '';
  const isPaidFake = mode === 'fake' && env.PERSONA_FAKE_PAID_LLM === '1';
  if (isPaidFake && (env.PERSONA_BRAIN_ORDER === undefined || !accessKey))
    throw new Error('Paid fake mode requires PERSONA_BRAIN_ORDER and PERSONA_DEMO_ACCESS_KEY');
  const missing = REQUIRED_REAL.filter((name) => !env[name]);
  if (mode === 'real' && missing.length)
    throw new Error(`Missing real-mode environment variables: ${missing.join(', ')}`);

  const needsKey = mode === 'real' || isPaidFake;
  const limit = new RateLimit(SESSIONS_PER_WINDOW, WINDOW_MS);
  const usesModels = env.PERSONA_BRAIN_ORDER !== undefined && needsKey;
  const fakeSecret = isPaidFake ? randomBytes(32).toString('base64url') : FAKE_BRAIN_SECRET;
  const server = PersonaServer.fromEnv(
    {
      personas: PERSONAS,
      maxConcurrentSessions: 1,
      logJson: env.PERSONA_LOG_JSON === '1',
      ...(usesModels
        ? {}
        : { brain: getBrain(mode === 'fake' ? 'demo' : (env.PERSONA_BRAIN ?? 'demo')) }),
      /** Start calls only for this demo's mode, with its key and within the rate limit. */
      authorize: (request, { remoteAddress = 'unknown' }) => {
        // The page believes that the server runs in another mode: never start a paid call then.
        if (request.headers.get(MODE_HEADER) !== mode) return null;
        if (needsKey && !isSame(request.headers.get(ACCESS_HEADER) ?? '', accessKey)) return null;
        if (!limit.allow(remoteAddress, performance.now()))
          throw new HttpError(429, { error: 'rate_limited' });
        return { demo: mode };
      },
      ...(mode === 'fake'
        ? {
            publicBaseUrl: 'http://localhost:8000',
            brainSecret: fakeSecret,
            brainMode: 'sdk',
            adapters: {
              anam: new FakeProviderAdapter('anam'),
              tavus: new FakeProviderAdapter('tavus'),
            },
          }
        : {}),
      ...overrides,
    },
    env,
  );

  const app = express();
  app.use(allowPage);
  // Before every body parser: the SDK reads the bodies of its requests itself.
  app.use(toNodeHandler(server));
  app.get('/persona-example/config', (_request, response) => {
    response.json({ mode, access_key_required: needsKey });
  });

  if (mode === 'fake')
    /**
     * Stands in for a provider: asks the SDK's brain route as Anam and Tavus do, so that the
     * demo in the browser goes through the same checks, push to talk included.
     */
    app.post(
      '/persona-example/fake-provider/:sessionId/respond',
      express.json({ limit: '32kb' }),
      async (request, response) => {
        const { text } = (request.body ?? {}) as { text?: unknown };
        if (typeof text !== 'string' || text.length < 1 || text.length > 4000) {
          response.status(422).json({ error: 'invalid_request', field: 'body.text' });
          return;
        }
        if (isPaidFake && !isSame(request.get(ACCESS_HEADER) ?? '', accessKey)) {
          response.status(401).json({ detail: { error: 'unauthorized' } });
          return;
        }
        // The marker of a real provider names its attempt; this one speaks for the newest.
        const { sessionId } = request.params;
        const session = await server.store.get(sessionId);
        if (!session) {
          response.status(404).json({ detail: { error: 'brain_refused' } });
          return;
        }
        const answer = await server.fetch(
          new Request('http://internal/persona/brain/chat/completions', {
            method: 'POST',
            headers: { authorization: `Bearer ${fakeSecret}` },
            body: JSON.stringify({
              model: 'fake',
              stream: true,
              messages: [
                { role: 'system', content: placeholder(session.id, session.attempts.at(-1)?.key) },
                { role: 'user', content: text },
              ],
            }),
          }),
        );
        if (answer.ok) response.json({ text: textOf(await answer.text()).trim() });
        else response.status(answer.status).json({ detail: { error: 'brain_refused' } });
      },
    );
  app.use(refuse);
  return { app, server };
}
