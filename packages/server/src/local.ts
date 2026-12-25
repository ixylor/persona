/**
 * Try an application on your own computer, without provider keys, avatars or cost.
 *
 * Anam and Tavus are replaced by stand-ins; everything else is the normal server. Use it with
 * `localAdapters` from `@ixylor/persona/local` in the browser, and never in production.
 */
import { randomBytes } from 'node:crypto';
import type { Env } from './config';
import { ConfigError, HttpError } from './errors';
import { logEvent } from './logging';
import { makeMarker } from './marker';
import type { BrainContext, Session } from './models';
import { SUPPORTED_PROVIDERS } from './providers/registry';
import type { StartResult } from './providers/base';
import { errorResponse } from './responses';
import { readBody, type RequestInfo } from './routes';
import { PersonaServer, type PersonaServerOptions } from './server';
import { FakeProviderAdapter } from './testing';
import { object, required, text } from './validate';

const PROVIDER_SETTINGS = [
  'adapters',
  'anamApiKey',
  'tavusApiKey',
  'publicBaseUrl',
  'brainSecret',
  'brainMode',
] as const;

/** Options of `PersonaServer`, without those about providers. */
export type LocalServerOptions = Omit<PersonaServerOptions, (typeof PROVIDER_SETTINGS)[number]>;

const MAX_BODY_BYTES = 32 * 1024;

const sayBody = object(
  'Say',
  {
    call: required(text({ min: 1, max: 128 })),
    text: required(text({ min: 1, max: 4000 })),
  },
  { wire: true },
);

/** The id of each call is a secret that only the call's own browser knows. */
class LocalAdapter extends FakeProviderAdapter {
  protected override callId(): string {
    return `local-${randomBytes(32).toString('base64url')}`;
  }

  override async start(session: Session): Promise<StartResult> {
    const result = await super.start(session);
    return result.type === 'tavus'
      ? { ...result, room_url: 'https://local.invalid', meeting_token: 'local' }
      : result;
  }
}

async function* repeat(ctx: BrainContext): AsyncGenerator<string, void> {
  yield await Promise.resolve(`You said: ${ctx.messages.at(-1)?.content ?? ''}`);
}

const LOOPBACK = /^(::ffff:)?127\.\d+\.\d+\.\d+$|^::1$/i;

function isThisComputer(request: Request, info: RequestInfo): boolean {
  if (!LOOPBACK.test(info.remoteAddress ?? '')) return false;
  // Behind a proxy on this computer every caller looks near: refuse what a proxy forwarded for
  // somebody else, and names other than this computer's own (DNS rebinding).
  const callers = (request.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((caller) => caller.trim())
    .filter(Boolean);
  if (!callers.every((caller) => caller === 'localhost' || LOOPBACK.test(caller))) return false;
  const host = request.headers.get('host') ?? new URL(request.url).host;
  const name = host
    .replace(/:\d*$/, '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return ['localhost', '127.0.0.1', '::1'].includes(name) || name.endsWith('.localhost');
}

/** The server of local mode: one more route carries what the user "says". */
class LocalPersonaServer extends PersonaServer {
  constructor(
    options: PersonaServerOptions,
    private readonly fakes: readonly LocalAdapter[],
  ) {
    super(options);
  }

  override async fetch(request: Request, info: RequestInfo = {}): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method !== 'POST' || pathname !== `${this.prefix}/local/say`)
      return super.fetch(request, info);
    try {
      return await this.said(request, info);
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error);
      throw error;
    }
  }

  private async said(request: Request, info: RequestInfo): Promise<Response> {
    const body = await readBody(request, sayBody, MAX_BODY_BYTES);
    if (!isThisComputer(request, info)) throw new HttpError(403, { error: 'local_only' });
    const adapter = this.fakes.find((fake) => fake.started.has(body.call));
    const call = adapter?.started.get(body.call);
    if (!call || adapter?.stopped.has(body.call))
      throw new HttpError(404, { error: 'session_not_found' });
    return this.answer(
      {
        stream: true,
        messages: [
          { role: 'system', content: makeMarker(call.sessionId, call.attemptKey) },
          { role: 'user', content: body.text },
        ],
      },
      request.signal,
    );
  }
}

/**
 * Make a server that runs calls on this computer only. Without a `brain` it repeats what was said.
 *
 * Refuses to start with provider keys in the environment, so a deployment that is meant to be real
 * never runs in this mode.
 */
export function localPersonaServer(
  options: LocalServerOptions = {},
  env: Env = process.env,
): PersonaServer {
  const refused = PROVIDER_SETTINGS.filter((name) => name in options);
  if (refused.length) throw new ConfigError(`local mode does not accept ${refused.join(', ')}`);
  if (env.ANAM_API_KEY || env.TAVUS_API_KEY)
    throw new ConfigError(
      'local mode refuses to start while ANAM_API_KEY or TAVUS_API_KEY is set. ' +
        'Use PersonaServer for real calls.',
    );
  const fakes = SUPPORTED_PROVIDERS.map((name) => new LocalAdapter(name));
  const server = new LocalPersonaServer(
    {
      ...options,
      ...(options.brain || options.brains ? {} : { brain: repeat }),
      adapters: Object.fromEntries(fakes.map((fake) => [fake.name, fake])),
      publicBaseUrl: 'https://local.invalid',
      brainSecret: randomBytes(32).toString('base64url'),
    },
    fakes,
  );
  logEvent(server.calls.core.logger, 'warn', 'local_mode.enabled');
  return server;
}
