/** The SDK behind real web servers: connections, bodies, headers and addresses as they arrive. */
import {
  Agent,
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { connect, type AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import express, { type Express, type RequestHandler } from 'express';
import fastify from 'fastify';
import { describe, expect, it, onTestFinished } from 'vitest';
import { Api } from '../../client/src/api';
import { personaPlugin } from '../src/fastify';
import { toNextHandlers } from '../src/next';
import { toNodeHandler } from '../src/node';
import { BRAIN_SECRET, build, never, pause, until, type Harness } from './kit';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

const nodePort = (harness: Harness): Promise<number> =>
  listen(createServer(toNodeHandler(harness.server)));

function expressPort(harness: Harness, ...before: RequestHandler[]): Promise<number> {
  const app = express();
  for (const handler of before) app.use(handler);
  app.use(toNodeHandler(harness.server));
  return listen(createServer(app));
}

async function fastifyPort(harness: Harness): Promise<number> {
  const app = fastify({ forceCloseConnections: true });
  await app.register(personaPlugin(harness.server));
  onTestFinished(() => app.close());
  await app.listen({ port: 0, host: '127.0.0.1' });
  return (app.server.address() as AddressInfo).port;
}

const servers: [string, (harness: Harness) => Promise<number>][] = [
  ['node:http', nodePort],
  ['Express', (harness) => expressPort(harness)],
  ['Express with express.json() first', (harness) => expressPort(harness, express.json())],
  ['Fastify', fastifyPort],
];

interface Answer {
  status: number;
  text: string;
  headers: IncomingHttpHeaders;
}

/** A plain request, which can send what `fetch` refuses to. */
function post(
  port: number,
  path: string,
  body: string,
  options: { headers?: Record<string, string>; agent?: Agent } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        port,
        host: '127.0.0.1',
        path,
        method: 'POST',
        ...(options.agent ? { agent: options.agent } : {}),
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          ...options.headers,
        },
      },
      (response) => {
        let text = '';
        response.on('data', (part: Buffer) => (text += part.toString()));
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, text, headers: response.headers });
        });
      },
    );
    request.setTimeout(4000, () => request.destroy(new Error('no answer')));
    request.on('error', reject);
    request.end(body);
  });
}

describe.each(servers)('%s', (_name, port) => {
  it('ends a call as the browser package asks for it, without a body', async () => {
    const harness = await build({
      order: ['tavus'],
      maxSessionsPerUser: 1,
      authorize: () => ({ user_id: 'u' }),
    });
    const call = await harness.call();
    const api = new Api(`http://127.0.0.1:${await port(harness)}/persona`, fetch, () => ({}));
    expect(await api.end(call.id, call.token)).toMatchObject({ stop: 'confirmed' });
    expect(harness.tavus.stopped).toEqual(['c1']);
    expect((await harness.post('/sessions', { persona: 'coach' })).status).toBe(200);
  });

  it.each([1000, 200_000, 3_000_000])(
    'answers the next request after it refused one with %i bytes',
    async (size) => {
      const harness = await build();
      const at = await port(harness);
      // One connection, as a proxy in front keeps it for many users.
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      onTestFinished(() => {
        agent.destroy();
      });
      const body = JSON.stringify('x'.repeat(size));
      const wrong = { authorization: 'Bearer wrong' };
      const first = await post(at, '/persona/brain/chat/completions', body, {
        headers: wrong,
        agent,
      });
      // A parser in front has its own limit.
      expect([401, 400, 413]).toContain(first.status);
      const next = await post(at, '/persona/brain/chat/completions', '{}', {
        headers: wrong,
        agent,
      });
      expect(next.status).toBe(401);
    },
  );

  it('reads a body that comes in pieces and refuses one that is too large', async () => {
    const harness = await build();
    const call = await harness.call();
    const at = await port(harness);
    const headers = { authorization: `Bearer ${call.token}` };
    const path = `/persona/sessions/${call.id}`;
    const turns = Array.from({ length: 20 }, () => ({
      role: 'user',
      text: 'x'.repeat(4000),
      provider: 'anam',
    }));
    const sent = await post(at, `${path}/transcript`, JSON.stringify({ turns }), { headers });
    expect(sent.status).toBe(200);
    const large = await post(at, `${path}/say`, JSON.stringify({ text: 'x'.repeat(50_000) }), {
      headers,
    });
    expect(large.status).toBe(413);
  });
});

it.each(['node:http2', 'Fastify'])(
  '%s: reads an HTTP/2 body without content-length',
  async (name) => {
    const harness = await build();
    let url: string;
    if (name === 'Fastify') {
      const app = fastify({ http2: true });
      await app.register(personaPlugin(harness.server));
      onTestFinished(() => app.close());
      url = await app.listen({ port: 0, host: '127.0.0.1' });
    } else {
      const server = createHttp2Server(toNodeHandler(harness.server));
      onTestFinished(() => {
        server.close();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }
    const client = connectHttp2(url);
    onTestFinished(() => {
      client.destroy();
    });
    const request = client.request({
      ':method': 'POST',
      ':path': '/persona/sessions',
      'content-type': 'application/json',
    });
    const status = new Promise((resolve, reject) => {
      request.once('response', (headers) => resolve(headers[':status']));
      request.once('error', reject);
    });
    request.resume();
    request.end('{"persona":"coach"}');
    expect(await status).toBe(200);
  },
);

it('Express: a route after the SDK can resume reading after answering', async () => {
  const harness = await build();
  const app = express();
  app.use(toNodeHandler(harness.server));
  const received = new Promise<number>((resolve, reject) => {
    app.post('/upload', (request, response) => {
      let bytes = 0;
      request.once('error', reject);
      request.once('end', () => resolve(bytes));
      request.once('data', (first: Buffer) => {
        bytes += first.byteLength;
        request.pause();
        response.status(202).end();
        setTimeout(() => {
          request.on('data', (part: Buffer) => (bytes += part.byteLength));
          request.resume();
        }, 150);
      });
    });
  });
  const port = await listen(createServer(app));
  const size = 1_000_000;
  const status = new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/upload',
      headers: { 'content-length': size },
    });
    request.once('response', (response) => {
      response.resume();
      request.end(Buffer.alloc(size - 1));
      resolve(response.statusCode);
    });
    request.once('error', reject);
    request.write(Buffer.alloc(1));
  });
  expect(await status).toBe(202);
  expect(await received).toBe(size);
});

it('Fastify: answers keep the headers that hooks have set', async () => {
  const harness = await build();
  const app = fastify({ forceCloseConnections: true });
  app.addHook('onRequest', async (_request, reply) => {
    reply.header('access-control-allow-origin', 'https://app.example');
    reply.header('vary', ['Origin', 'Accept']);
  });
  await app.register(personaPlugin(harness.server));
  onTestFinished(() => app.close());
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const { headers } = await fetch(`${url}/persona/health`);
  expect(headers.get('access-control-allow-origin')).toBe('https://app.example');
  expect(headers.get('vary')).toContain('Origin');
  expect(headers.get('content-type')).toContain('application/json');
});

describe('addresses', () => {
  function guarded(harness: Harness): Express {
    const app = express();
    app.use('/persona/sessions', (_request, response) => void response.status(429).end());
    app.use(toNodeHandler(harness.server));
    app.post('/hello', (_request, response) => void response.send('hi'));
    return app;
  }

  it.each(['/persona/x/../sessions', '/persona/./sessions', '/persona/%2e%2e/persona/sessions'])(
    'a guard in front cannot be avoided with %s',
    async (path) => {
      const harness = await build();
      const port = await listen(createServer(guarded(harness)));
      const body = '{"persona":"coach"}';
      expect((await post(port, '/persona/sessions', body)).status).toBe(429);
      expect([404, 429]).toContain((await post(port, path, body)).status);
      expect(harness.anam.started).toEqual([]);
      const plain = await nodePort(harness);
      expect((await post(plain, path, body)).status).toBe(404);
    },
  );

  it.each(['a:b@c', 'x/../y', 'a b', '[::1'])('ignores the host name %s', async (host) => {
    const harness = await build();
    const port = await listen(createServer(guarded(harness)));
    const headers = { host };
    expect((await post(port, '/hello', '{}', { headers })).text).toBe('hi');
    expect((await post(port, '/persona/health', '{}', { headers })).status).toBe(405);
  });
});

it('passes on every cookie of an answer from authorize', async () => {
  const headers = new Headers([
    ['set-cookie', 'a=1'],
    ['set-cookie', 'b=2'],
  ]);
  const harness = await build({
    authorize: () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- allowed by authorize
      throw new Response('no', { status: 403, headers });
    },
  });
  const answer = await post(await nodePort(harness), '/persona/sessions', '{"persona":"coach"}');
  expect(answer.status).toBe(403);
  expect(answer.headers['set-cookie']).toEqual(['a=1', 'b=2']);
});

it('stops the model at once when the provider hangs up, also after a garbage collection', async () => {
  let stoppedAt = 0;
  const harness = await build({
    async *brain(ctx) {
      ctx.signal.addEventListener('abort', () => {
        stoppedAt = performance.now();
      });
      yield 'first';
      await never;
    },
  });
  const port = await nodePort(harness);
  const call = await harness.call();
  const body = JSON.stringify(await call.brainBody('Hi'));
  const socket = connect(port, '127.0.0.1');
  let received = '';
  socket.on('data', (part) => (received += part.toString()));
  socket.write(
    'POST /persona/brain/chat/completions HTTP/1.1\r\nhost: x\r\n' +
      `authorization: Bearer ${BRAIN_SECRET}\r\ncontent-length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`,
  );
  await until(() => received.includes('first'));
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  for (let round = 0; round < 5; round++) {
    collect();
    await pause(20);
  }
  const left = performance.now();
  socket.destroy();
  await until(() => stoppedAt > 0);
  expect(stoppedAt - left).toBeLessThan(1000);
});

it('Next.js: a stopped server answers 503', async () => {
  const harness = await build();
  const { GET } = toNextHandlers(harness.server);
  expect((await GET(new Request('http://x/persona/health'))).status).toBe(200);
  await harness.server.stop();
  const answer = await GET(new Request('http://x/persona/health'));
  expect([answer.status, await answer.json()]).toEqual([503, { error: 'server_not_started' }]);
});

it('fetch: stops the model on abort after garbage collection', async () => {
  let stoppedAt = 0;
  const harness = await build({
    async *brain(ctx) {
      ctx.signal.addEventListener('abort', () => {
        stoppedAt = performance.now();
      });
      yield 'first';
      await never;
    },
  });
  const call = await harness.call();
  const body = JSON.stringify(await call.brainBody('Hi'));
  const controller = new AbortController();
  async function answer(): Promise<Response> {
    return harness.server.fetch(
      new Request('http://x/persona/brain/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${BRAIN_SECRET}` },
        body,
        signal: controller.signal,
      }),
    );
  }
  const reader = (await answer()).body?.getReader();
  onTestFinished(() => reader?.cancel());
  await reader?.read();
  const first = await reader?.read();
  expect(new TextDecoder().decode(first?.value)).toContain('first');

  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  for (let round = 0; round < 5; round++) {
    collect();
    await pause(20);
  }
  const left = performance.now();
  controller.abort();
  await until(() => stoppedAt > 0);
  expect(stoppedAt - left).toBeLessThan(1000);
});
