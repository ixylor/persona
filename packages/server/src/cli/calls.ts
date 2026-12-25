/** `list`, `status` and `kill-all`: the open calls of this SDK at the providers. */
import { errorClass } from '../async';
import { capitalized } from '../errors';
import { AnamAdapter } from '../providers/anam';
import { IncompleteListingError, type OwnedCall, type ProviderAdapter } from '../providers/base';
import { PROVIDERS, SUPPORTED_PROVIDERS } from '../providers/registry';
import { TavusAdapter } from '../providers/tavus';
import { variable, type Io } from './io';

interface OpenCalls {
  providers: ProviderAdapter[];
  calls: { adapter: ProviderAdapter; call: OwnedCall }[];
  /** Open Anam sessions of all apps on the account. */
  anamAccount: number | null;
  /** What could not be read. */
  errors: string[];
}

/** The adapters whose key is set; an empty list was explained to the user. */
function configuredProviders(io: Io): ProviderAdapter[] {
  const { env, fetch } = io;
  const adapters: ProviderAdapter[] = [];
  for (const name of SUPPORTED_PROVIDERS) {
    const { keyEnv } = PROVIDERS[name];
    const apiKey = variable(env, keyEnv);
    if (!apiKey) io.out(`${capitalized(name)}: skipped (${keyEnv} not set)`);
    else if (name === 'anam')
      adapters.push(new AnamAdapter({ apiKey, apiKeyId: env.ANAM_API_KEY_ID ?? null, fetch }));
    else adapters.push(new TavusAdapter({ apiKey, env, fetch }));
  }
  if (adapters.length === 0)
    io.err('No provider API keys set. Set ANAM_API_KEY or TAVUS_API_KEY to continue.');
  return adapters;
}

/** List each provider on its own: one that fails never hides the calls of another. */
async function openCalls(io: Io): Promise<OpenCalls | null> {
  const providers = configuredProviders(io);
  if (providers.length === 0) return null;
  const found: OpenCalls = { providers, calls: [], anamAccount: null, errors: [] };
  for (const adapter of providers) {
    if (adapter instanceof AnamAdapter)
      try {
        found.anamAccount = await adapter.accountActiveCount();
      } catch (error) {
        found.errors.push(`anam account count: ${errorClass(error)}`);
      }
    let calls: OwnedCall[] = [];
    try {
      calls = await adapter.listActive();
    } catch (error) {
      if (error instanceof IncompleteListingError) {
        calls = error.items;
        found.errors.push(error.message);
      } else found.errors.push(`${adapter.name} listing: ${errorClass(error)}`);
    }
    found.calls.push(...calls.map((call) => ({ adapter, call })));
  }
  return found;
}

function reportErrors(io: Io, errors: readonly string[]): void {
  for (const error of errors) io.out(`  INCOMPLETE - ${error} failed`);
  if (errors.length) io.out('Results are incomplete; check the provider dashboards.');
}

function printCalls(io: Io, { calls }: OpenCalls): void {
  for (const { adapter, call } of calls)
    io.out(`  ${adapter.name} ${call.providerSessionId} (${call.sessionId})`);
  io.out(`SDK sessions open: ${calls.length}`);
}

/** Show how many calls are open. Returns 0, or 2 when that is not certain. */
export async function status(io: Io): Promise<number> {
  const found = await openCalls(io);
  if (!found) return 2;
  const counts = found.providers.map((provider) => {
    const count = found.calls.filter(({ adapter }) => adapter === provider).length;
    return `${capitalized(provider.name)} active: ${count}`;
  });
  io.out(`Ours - ${counts.join('; ')}`);
  if (found.anamAccount !== null)
    io.out(`Anam account-wide active (all apps): ${found.anamAccount}`);
  reportErrors(io, found.errors);
  return found.errors.length ? 2 : 0;
}

/** Show the open calls. Returns 0, or 2 when the list may not be complete. */
export async function listCalls(io: Io): Promise<number> {
  const found = await openCalls(io);
  if (!found) return 2;
  printCalls(io, found);
  reportErrors(io, found.errors);
  return found.errors.length ? 2 : 0;
}

/**
 * End every open call this SDK made with the configured keys, whichever server started it.
 *
 * Asks first, unless `isConfirmed`. Returns 1 when nothing was ended because nobody confirmed it,
 * and 2 when something could not be listed or ended.
 */
export async function killAll(io: Io, isConfirmed: boolean): Promise<number> {
  const found = await openCalls(io);
  if (!found) return 2;
  const { calls, errors } = found;
  printCalls(io, found);
  if (!isConfirmed) {
    if (!io.isInteractive()) {
      io.err("'kill-all' needs --yes when nobody can answer a question; nothing was ended.");
      reportErrors(io, errors);
      return errors.length ? 2 : 1;
    }
    if (calls.length === 0) {
      reportErrors(io, errors);
      return errors.length ? 2 : 0;
    }
    const answer = await io.ask(`End ${calls.length} session(s)? [y/N] `).catch(() => '');
    if (!['y', 'yes'].includes(answer.trim().toLowerCase())) {
      io.out('Aborted.');
      reportErrors(io, errors);
      return 1;
    }
  }
  let failures = 0;
  for (const { adapter, call } of calls)
    try {
      await adapter.stop(call.providerSessionId);
    } catch (error) {
      failures += 1;
      io.out(`  failed to end ${call.providerSessionId}: ${errorClass(error)}`);
    }
  io.out(`Ended: ${calls.length - failures}; failed: ${failures}`);
  reportErrors(io, errors);
  return failures || errors.length ? 2 : 0;
}
