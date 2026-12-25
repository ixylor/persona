import { defineConfig } from 'tsup';
export default defineConfig({
  entry: [
    'src/index.ts',
    'src/node.ts',
    'src/fastify.ts',
    'src/next.ts',
    'src/local.ts',
    'src/testing.ts',
    'src/bin.ts',
  ],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  target: 'node22',
  // One copy of each class, whichever entry points an application imports.
  splitting: true,
  removeNodeProtocol: false,
  external: ['fastify', 'openai', '@anthropic-ai/sdk', '@google/genai'],
});
