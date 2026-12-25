/** Use a `PersonaServer` with Node's `http` module, Express or anything that is like them. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { PersonaServer } from './server';

/** What Express and body parsers add to a request. */
interface ExtendedRequest extends IncomingMessage {
  originalUrl?: string;
  body?: unknown;
  rawBody?: Uint8Array | string;
}

/** A request handler for `http.createServer(handler)` and `app.use(handler)`. */
export type NodeHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  next?: (error?: unknown) => void,
) => void;

/** The body of a request, also when something in front of the SDK has read it already. */
function bodyOf(request: ExtendedRequest): BodyInit | null {
  if (request.method === 'GET' || request.method === 'HEAD') return null;
  if (!request.readableDidRead) return Readable.toWeb(request) as ReadableStream<Uint8Array>;
  const { rawBody, body } = request;
  if (rawBody !== undefined) return typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody);
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  return body === undefined ? null : JSON.stringify(body);
}

function urlOf(request: ExtendedRequest): string {
  const protocol = 'encrypted' in request.socket ? 'https' : 'http';
  const host = request.headers.host ?? 'localhost';
  const path = request.originalUrl ?? request.url ?? '/';
  const base = URL.canParse(`${protocol}://${host}`) ? `${protocol}://${host}` : 'http://localhost';
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

function toRequest(request: ExtendedRequest, url: string, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers))
    for (const item of Array.isArray(value) ? value : [value])
      if (item !== undefined && !name.startsWith(':')) headers.append(name, item);
  const init: RequestInit & { duplex: 'half' } = {
    method: request.method ?? 'GET',
    headers,
    body: bodyOf(request),
    signal,
    duplex: 'half',
  };
  return new Request(url, init);
}

/** Resolves when the response can take more, or is closed. */
function writable(response: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      response.off('drain', done);
      response.off('close', done);
      resolve();
    };
    response.on('drain', done);
    response.on('close', done);
  });
}

async function send(answer: Response, response: ServerResponse): Promise<void> {
  response.statusCode = answer.status;
  answer.headers.forEach((value, name) => {
    response.setHeader(name, value);
  });
  if (!answer.headers.get('content-type')?.startsWith('text/event-stream')) {
    response.end(Buffer.from(await answer.arrayBuffer()));
    return;
  }
  response.flushHeaders();
  const reader = answer.body?.getReader();
  for (;;) {
    const next = await reader?.read();
    if (!next || next.done) break;
    if (!response.destroyed && !response.write(next.value)) await writable(response);
    if (response.destroyed) {
      await reader?.cancel();
      return;
    }
  }
  response.end();
}

/**
 * Make a request handler. In Express, use it before any body parser: Tavus webhooks are verified
 * on the exact bytes. Requests outside the server's prefix go to `next`, or get a `404`.
 */
export function toNodeHandler(server: PersonaServer): NodeHandler {
  return (request, response, next) => {
    const gone = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) gone.abort();
    });
    const handle = async (): Promise<void> => {
      const url = urlOf(request);
      // Only then touch the body: another route may want it.
      if (next && !server.handles(new Request(url))) {
        next();
        return;
      }
      const { remoteAddress } = request.socket;
      await send(
        await server.fetch(toRequest(request, url, gone.signal), { remoteAddress }),
        response,
      );
    };
    handle().catch((error: unknown) => {
      if (next && !response.headersSent) next(error);
      else response.destroy();
    });
  };
}
