import type { NextConfig } from 'next';

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
const server = env?.PERSONA_SERVER_URL ?? 'http://localhost:8000';
const config: NextConfig = {
  // Lets a second dev server (e.g. real mode on another port) run beside the first.
  distDir: env?.NEXT_DIST_DIR ?? '.next',
  async rewrites() {
    return [
      { source: '/persona/:path*', destination: `${server}/persona/:path*` },
      { source: '/persona-example/:path*', destination: `${server}/persona-example/:path*` },
    ];
  },
};
export default config;
