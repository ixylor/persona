import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const source = fileURLToPath(new URL('./src/', import.meta.url));

export default defineConfig({
  // The examples of the README import the package by its name.
  resolve: {
    alias: [
      { find: /^@ixylor\/persona-server$/, replacement: `${source}index.ts` },
      { find: /^@ixylor\/persona-server\/(.+)$/, replacement: `${source}$1.ts` },
    ],
  },
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/bin.ts'],
      thresholds: { lines: 95, branches: 90, functions: 95, statements: 95 },
    },
    environment: 'node',
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/no-network.ts'],
    // Loading the packages of the models takes seconds on a busy machine.
    testTimeout: 20_000,
  },
});
