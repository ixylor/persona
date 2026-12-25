import { defineConfig } from 'vitest/config';
export default defineConfig({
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
  },
});
