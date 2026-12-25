/** Reading an environment file. */
import { readFileSync } from 'node:fs';
import { ConfigError } from '../errors';

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
const QUOTED = /^(?:'([^']*)'|"([^"]*)")\s*(?:#.*)?$/;

/** Add the variables of a file to `env`. Those that are set already win. */
export function loadEnvFile(path: string, env: Record<string, string | undefined>): void {
  const lines = readFileSync(path, 'utf8')
    .replace(/^\ufeff/, '')
    .split(/\r\n|\n|\r/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    // Never show the line itself: it may hold a secret.
    const invalid = (what: string): ConfigError => new ConfigError(`${path}:${index + 1}: ${what}`);
    const [, name, given = ''] = LINE.exec(line) ?? [];
    if (name === undefined) throw invalid('expected KEY=VALUE');
    let value: string;
    if (/^['"]/.test(given)) {
      const quoted = QUOTED.exec(given);
      if (!quoted) throw invalid('invalid quoted value');
      value = quoted[1] ?? quoted[2] ?? '';
    } else value = (given.split(/(?:^|\s+)#/, 1)[0] ?? '').trimEnd();
    env[name] ??= value;
  }
}
