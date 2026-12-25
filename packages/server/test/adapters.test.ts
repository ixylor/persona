/** The server behind Node's `http`, Express, Fastify and Next.js, over real connections. */
import { createHmac } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import fastify from 'fastify';
import { describe, expect, it, onTestFinished } from 'vitest';
import { personaPlugin } from '../src/fastify';
import { localPersonaServer } from '../src/local';
import { toNextHandlers } from '../src/next';
import { toNodeHandler, type NodeHandler } from '../src/node';
import {
  BRAIN_SECRET,
  build,
  Call,
  CALLBACK_SECRET,
  Logs,
  never,
  readAnswer,
  spoken,
  until,
  type Data,
  type Harness,
} from './kit';

/** Listen on a free port until the test ends. */
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Frame = (h: Harness) => Promise<string>;
const frames: [string, Frame][] = [
  ['http', ({ server }) => listen(createServer(toNodeHandler(server)))],
  [
    'Express',
    ({ server }) => {
      const app = express();
      app.use(toNodeHandler(server));
      app.use(express.json());
      app.get('/hello', (_, response) => void response.send('hello'));
      return listen(createServer(app));
    },
  ],
  [
    'Express below its own path',
    ({ server }) => {
      const app = express();
      app.use('/persona', toNodeHandler(server) as express.RequestHandler);
      return listen(createServer(app));
    },
  ],
  [
    'Express behind a JSON parser',
    ({ server }) => {
      const app = express();
      const keep = (request: object, _: unknown, rawBody: Buffer): void => {
        Object.assign(request, { rawBody });
      };
      app.use(express.json({ verify: keep }));
      app.use(toNodeHandler(server));
      return listen(createServer(app));
    },
  ],
  [
    'Fastify',
    async ({ server }) => {
      // The client of these tests may hold a spare connection that Fastify would wait for.
      const app = fastify({ forceCloseConnections: true });
      await app.register(personaPlugin(server));
      app.get('/hello', () => 'hello');
      onTestFinished(() => app.close());
      return app.listen({ port: 0, host: '127.0.0.1' });
    },
  ],
];

describe.each(frames)('behind %s', (name, frame) => {
  const post = (url: string, json: unknown, token?: string): Promise<Response> =>
    fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(json),
    });

  it('a call starts, gets replies and ends', async () => {
    const h = await build({
      order: ['tavus'],
      async *brain() {
        yield 'Hello';
        yield ' you';
      },
    });
    const url = `${await frame(h)}/persona`;
    expect(await (await fetch(`${url}/health`)).json()).toEqual({ ok: true });
    const started = await post(`${url}/sessions`, { persona: 'coach' });
    expect(started.status).toBe(200);
    const call = new Call(h, (await started.json()) as Data);
    const reply = await post(
      `${url}/brain/chat/completions`,
      await call.brainBody('Hi'),
      BRAIN_SECRET,
    );
    expect(reply.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(spoken(await readAnswer(reply))).toBe('Hello you');
    const event = JSON.stringify({ conversation_id: 'c1', event_type: 'noop', a: 'é' });
    const webhook = await fetch(`${url}/webhooks/tavus`, {
      method: 'POST',
      body: event,
      headers: {
        'content-type': 'application/json',
        'x-tavus-signature': createHmac('sha256', CALLBACK_SECRET).update(event).digest('hex'),
      },
    });
    expect(webhook.status).toBe(200);
    // A beacon sends its body as text.
    const beacon = await fetch(`${url}/sessions/${call.id}/end`, {
      method: 'POST',
      body: JSON.stringify({ client_token: call.token }),
    });
    expect(beacon.status).toBe(200);
    expect(h.tavus.stopped).toEqual(['c1']);
  });

  it('a reply arrives piece by piece, and ends when the provider leaves', async () => {
    let isCancelled = false;
    const h = await build({
      async *brain(ctx) {
        ctx.signal.addEventListener('abort', () => {
          isCancelled = true;
        });
        yield 'first';
        await never;
      },
    });
    const url = `${await frame(h)}/persona/brain/chat/completions`;
    const call = await h.call();
    const gone = new AbortController();
    const reply = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${BRAIN_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(await call.brainBody('Hi')),
      signal: gone.signal,
    });
    const reader = reply.body?.getReader();
    let text = '';
    while (!text.includes('first')) {
      const piece = await reader?.read();
      text += new TextDecoder().decode(piece?.value);
    }
    gone.abort();
    await until(() => isCancelled, 'the brain to be cancelled');
    await until(async () => (await call.history()).at(-1)?.interrupted);
  });

  it('other paths are not taken', async () => {
    const h = await build();
    const url = await frame(h);
    const { status } = await fetch(`${url}/hello`);
    const hasRoute = name === 'Express' || name === 'Fastify';
    expect(status).toBe(hasRoute ? 200 : 404);
    expect((await fetch(`${url}/persona/unknown`)).status).toBe(404);
  });
});

describe('the handler for Node', () => {
  it('tells the server who asks, for local mode', async () => {
    const server = localPersonaServer({ logger: new Logs() }, {});
    await server.start();
    onTestFinished(() => server.stop());
    const url = await listen(createServer(toNodeHandler(server)));
    const answer = await fetch(`${url}/persona/local/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ call: 'unknown', text: 'Hi' }),
    });
    expect(answer.status).toBe(404); // and not 403
  });

  it('survives strange requests', async () => {
    const h = await build();
    const url = await listen(createServer(toNodeHandler(h.server)));
    const ask = (path: string, headers: Record<string, string | string[]>): Promise<number> =>
      new Promise((resolve, reject) => {
        const { port } = new URL(url);
        httpRequest({ host: '127.0.0.1', port, path, headers }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        })
          .on('error', reject)
          .end();
      });
    expect(await ask('//persona/health', { host: 'a b' })).toBe(404);
    expect(await ask('/persona/health', { host: '???' })).toBe(200);
    expect(await ask('/persona/health', { 'x-many': ['a', 'b'] })).toBe(200);
  });

  it.each(['text', 'bytes', 'object', 'nothing'])(
    'uses a body that was read before: %s',
    async (kind) => {
      const h = await build();
      const handler: NodeHandler = toNodeHandler(h.server);
      const url = await listen(
        createServer((request, response) => {
          const parts: Buffer[] = [];
          request.on('data', (part: Buffer) => parts.push(part));
          request.on('end', () => {
            const raw = Buffer.concat(parts);
            const text = raw.toString();
            const body = { text, bytes: raw, object: text && (JSON.parse(text) as Data) }[kind];
            handler(Object.assign(request, { body }), response);
          });
        }),
      );
      const { status } = await fetch(`${url}/persona/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ persona: 'coach' }),
      });
      expect(status).toBe(kind === 'nothing' ? 422 : 200);
    },
  );

  it('passes an unexpected failure on, or closes the connection', async () => {
    const h = await build();
    h.server.fetch = () => Promise.reject(new Error('unexpected'));
    const app = express();
    app.use(toNodeHandler(h.server));
    app.use(((_error, _request, response, next) => {
      response.status(500).send('handled');
      if (!response.headersSent) next();
    }) as express.ErrorRequestHandler);
    const answer = await fetch(`${await listen(createServer(app))}/persona/health`);
    expect(await answer.text()).toBe('handled');
    const plain = await listen(createServer(toNodeHandler(h.server)));
    await expect(fetch(`${plain}/persona/health`)).rejects.toThrow();
  });

  it('leaves the bodies of other routes to them, also large ones', async () => {
    const h = await build();
    const app = express();
    app.use(toNodeHandler(h.server));
    app.post('/upload', express.json({ limit: '1mb' }), (request, response) => {
      response.json({ size: (request.body as { text: string }).text.length });
    });
    const url = await listen(createServer(app));
    const answer = await fetch(`${url}/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(500_000) }),
    });
    expect(await answer.json()).toEqual({ size: 500_000 });
  });

  it('waits for a slow reader', async () => {
    const h = await build({
      async *brain() {
        for (let i = 0; i < 300; i += 1) yield 'x'.repeat(10_000);
      },
    });
    const url = await listen(createServer(toNodeHandler(h.server)));
    const reply = await fetch(`${url}/persona/brain/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BRAIN_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(await (await h.call()).brainBody('Hi')),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(spoken(await readAnswer(reply))).toHaveLength(3_000_000);
  });
});

it('starts and stops the server with a Fastify app', async () => {
  const h = await build({ isStarted: false, order: ['tavus'] });
  const app = fastify();
  await app.register(personaPlugin(h.server));
  await app.ready();
  await h.call();
  await app.close();
  expect(h.tavus.stopped).toEqual(['c1']);
});

it('leaves the body parsers of a Fastify app alone', async () => {
  const h = await build();
  const app = fastify();
  await app.register(personaPlugin(h.server));
  app.post('/echo', (request) => request.body);
  onTestFinished(() => app.close());
  const answer = await app.inject({ method: 'POST', url: '/echo', payload: { a: 1 } });
  expect(answer.json()).toEqual({ a: 1 });
});

it('starts with the first request in Next.js', async () => {
  const h = await build({ isStarted: false });
  const { GET, POST } = toNextHandlers(h.server);
  expect((await GET(new Request('http://test/persona/health'))).status).toBe(200);
  const answer = await POST(
    new Request('http://test/persona/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ persona: 'coach' }),
    }),
  );
  expect(answer.status).toBe(200);
  await h.server.stop();
});
