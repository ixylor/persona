/** Use a `PersonaServer` in a Next.js route handler. */
import type { PersonaServer } from './server';

type RouteHandler = (request: Request) => Promise<Response>;

/**
 * Make the handlers for `app/persona/[...path]/route.ts`:
 *
 * ```ts
 * export const runtime = 'nodejs';
 * export const { GET, POST } = toNextHandlers(server);
 * ```
 *
 * The first request starts the server. It needs one process that keeps running, so `next start` on
 * a server or in a container, not serverless functions.
 */
export function toNextHandlers(server: PersonaServer): { GET: RouteHandler; POST: RouteHandler } {
  const handle: RouteHandler = async (request) => {
    if (server.isStopped) return Response.json({ error: 'server_not_started' }, { status: 503 });
    await server.start();
    return server.fetch(request);
  };
  return { GET: handle, POST: handle };
}
