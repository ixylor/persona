/** Starts the example. Run it with `npm start`. */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from './app';

const inFolder = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// Variables that are already set win. Inside the repository its own .env is used as well.
const files = [inFolder('.env')];
if (existsSync(inFolder('../../packages/server/package.json'))) files.push(inFolder('../../.env'));
for (const file of files) if (existsSync(file)) process.loadEnvFile(file);

const port = Number(process.env.PORT ?? 8000);
const { app, server } = createApp();
await server.start();
const http = app.listen(port, () => {
  console.log(`Persona server on http://localhost:${port}`);
});

/** End all calls first: they cost money as long as they run. */
async function shutDown(): Promise<void> {
  await server.stop();
  http.close();
  http.closeAllConnections();
}
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void shutDown();
  });
