import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 60000,
  use: {
    baseURL: 'http://localhost:3000',
    ...devices['Desktop Chrome'],
    launchOptions: {
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    },
  },
  webServer: [
    {
      command:
        'uv run --offline --cache-dir ../../packages/python/.uv-cache --project ../../packages/python uvicorn app:app --port 8000',
      cwd: 'examples/fastapi-server',
      url: 'http://localhost:8000/persona-example/config',
      reuseExistingServer: true,
      env: { PERSONA_MODE: 'fake' },
    },
    {
      command: 'npm run dev -w ixylor-persona-example-nextjs',
      url: 'http://localhost:3000',
      reuseExistingServer: true,
      env: { CI: '1' },
    },
  ],
});
