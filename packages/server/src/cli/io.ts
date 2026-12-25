/** What the commands use of the outside world, so tests can replace it. */
import { lookup } from 'node:dns/promises';
import { createInterface } from 'node:readline/promises';
import { monotonic, sleep } from '../async';
import type { Env } from '../config';
import { HttpClient, type Fetch } from '../http';

export interface Io {
  env: Record<string, string | undefined>;
  /** Print a line for the user. */
  out: (line: string) => void;
  /** Print a line about a problem. */
  err: (line: string) => void;
  fetch: Fetch;
  /** Reject when a host name does not exist. */
  resolveHost: (host: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  /** Monotonic milliseconds. */
  now: () => number;
  /** True when somebody can answer questions. */
  isInteractive: () => boolean;
  ask: (question: string) => Promise<string>;
}

export const processIo: Io = {
  env: process.env,
  out: (line) => {
    process.stdout.write(`${line}\n`);
  },
  err: (line) => {
    process.stderr.write(`${line}\n`);
  },
  fetch: (url, init) => globalThis.fetch(url, init),
  resolveHost: async (host) => {
    await lookup(host);
  },
  sleep: (ms) => sleep(ms),
  now: monotonic,
  isInteractive: () => process.stdin.isTTY,
  ask: async (question) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await prompt.question(question);
    } finally {
      prompt.close();
    }
  },
};

/** Ends a command with a message and an exit code. */
export class CliError extends Error {
  override readonly name = 'CliError';
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export function httpClient(io: Io): HttpClient {
  return new HttpClient(io.fetch);
}

/** The value of a variable without spaces around it; empty when unset. */
export function variable(env: Env, name: string): string {
  return env[name]?.trim() ?? '';
}
