import { defineConfig } from '@playwright/test';
import base from './playwright.config';

/** The same browser tests against the Node.js server, on ports of their own. */
export default defineConfig({
  ...base,
  use: { ...base.use, baseURL: 'http://localhost:3010' },
  webServer: [
    {
      command: 'npm start -w ixylor-persona-example-node',
      url: 'http://localhost:8010/persona-example/config',
      env: { PERSONA_MODE: 'fake', PORT: '8010' },
    },
    {
      command: 'npm exec -w ixylor-persona-example-nextjs -- next dev -p 3010',
      url: 'http://localhost:3010',
      env: { CI: '1', PERSONA_SERVER_URL: 'http://localhost:8010' },
    },
  ],
});
