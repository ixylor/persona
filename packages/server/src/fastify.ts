/** Use a `PersonaServer` with Fastify. */
import type { FastifyPluginAsync } from 'fastify';
import { toNodeHandler } from './node';
import type { PersonaServer } from './server';

/**
 * Make a plugin: `await app.register(personaPlugin(server))`. It starts the server, serves its
 * routes and stops it when the app closes. Register it without a `prefix`: the server has its own.
 */
export function personaPlugin(server: PersonaServer): FastifyPluginAsync {
  return async (app) => {
    const handler = toNodeHandler(server);
    // The SDK reads the bodies itself, only inside this plugin.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', (_request, _payload, done) => {
      done(null);
    });
    app.all(`${server.prefix}/*`, (request, reply) => {
      // What hooks have set, for example the headers of @fastify/cors.
      for (const [name, value] of Object.entries(reply.getHeaders()))
        if (value !== undefined) reply.raw.setHeader(name, value);
      reply.hijack();
      handler(request.raw, reply.raw);
    });
    // Before Fastify waits for open connections, so running calls do not hold it up.
    app.addHook('preClose', () => server.stop());
    await server.start();
  };
}
