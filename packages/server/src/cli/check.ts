/** `ixylor-persona check`: is this deployment ready for a call? */
import { randomBytes } from 'node:crypto';
import { errorClass, withTimeout } from '../async';
import { FallbackBrain } from '../brains/fallback';
import {
  BUILT_IN_BRAINS,
  checkBrainEnv,
  checkBuiltInOrder,
  createBuiltIn,
} from '../brains/registry';
import { envSettings, parsePersona, parseProviderOrder, validateProviderOrder } from '../config';
import type { ProviderResponse } from '../http';
import { BrainContext } from '../models';
import { PROVIDERS, SUPPORTED_PROVIDERS } from '../providers/registry';
import { secretProblem } from '../server';
import { httpsMountUrl } from '../url';
import { isRecord } from '../validate';
import { checkHealth } from './health';
import { httpClient, variable, type Io } from './io';

const REQUEST_MS = 10_000;
const BRAIN_MS = 15_000;

export interface CheckOptions {
  publicBaseUrl?: string | undefined;
  prefix: string;
  /** Also ask the first model for a word. */
  brain: boolean;
  /** Also send the real secret to the server. */
  verifyBrainSecret: boolean;
}

/** Collect what a step throws as a problem. */
function collect(problems: string[], step: () => void): void {
  try {
    step();
  } catch (error) {
    problems.push((error as Error).message);
  }
}

/** Run the checks and return the exit code: 0 when ready, else 2. */
export async function check(io: Io, options: CheckOptions): Promise<number> {
  const { env } = io;
  const settings = envSettings(env);
  const problems: string[] = [];
  const configured = SUPPORTED_PROVIDERS.filter((name) => variable(env, PROVIDERS[name].keyEnv));
  let providers = configured;
  collect(problems, () => {
    if (settings.providerOrder !== null)
      providers = validateProviderOrder(parseProviderOrder(settings.providerOrder), null);
  });
  if (providers.length === 0)
    problems.push('Set ANAM_API_KEY or TAVUS_API_KEY for the deployment.');
  else
    collect(problems, () => {
      validateProviderOrder(providers, new Set(configured));
    });
  const mode = settings.brainMode;
  if (mode !== null && mode !== 'sdk' && mode !== 'provider')
    problems.push('PERSONA_BRAIN_MODE must be "sdk" or "provider".');
  const report = (): boolean => {
    for (const problem of problems) io.err(problem);
    return problems.length > 0;
  };
  if (mode === 'provider') {
    if (report()) return 2;
    io.out(
      'Provider-hosted brain mode: setup is unnecessary. ' +
        'The server validates your resource IDs when you validate or start a persona.',
    );
    return 0;
  }
  const secrets = secretProblem(
    { brain: settings.brainSecret ?? '', callback: settings.tavusCallbackSecret ?? '' },
    { brain: false, callback: configured.includes('tavus') },
  );
  if (secrets) problems.push(`PERSONA_TAVUS_CALLBACK_SECRET ${secrets.problem}.`);
  collect(problems, () => {
    if (env.PERSONA_BRAIN_ORDER !== undefined)
      checkBuiltInOrder(
        env.PERSONA_BRAIN_ORDER.split(',').map((name) => name.trim()),
        env,
      );
  });
  const needed = [
    'PERSONA_BRAIN_SECRET',
    ...(providers.includes('anam') ? ['ANAM_API_KEY', 'ANAM_LLM_ID'] : []),
    ...(providers.includes('tavus')
      ? ['TAVUS_API_KEY', 'TAVUS_PAL_ID', 'PERSONA_TAVUS_CALLBACK_SECRET']
      : []),
  ];
  for (const name of needed) if (!variable(env, name)) problems.push(`${name} is required.`);
  await checkServer(io, options, problems);
  if (report()) return 2;
  if (options.brain && !(await checkBrain(io))) return 2;
  io.out('Deployment check passed.');
  return 0;
}

async function checkServer(io: Io, options: CheckOptions, problems: string[]): Promise<void> {
  const { env } = io;
  const url = options.publicBaseUrl ?? env.PERSONA_PUBLIC_BASE_URL;
  if (!url) {
    problems.push('Set PERSONA_PUBLIC_BASE_URL or pass --public-base-url.');
    return;
  }
  let base = '';
  collect(problems, () => {
    base = httpsMountUrl(url, options.prefix);
  });
  if (!base) return;
  try {
    await withTimeout(checkHealth(io, base), REQUEST_MS);
    io.out(`HTTPS health OK at ${base}/health`);
  } catch {
    problems.push(`Could not reach ${base}/health over HTTPS or verify its response.`);
  }
  const route = `${base}/brain/v1/chat/completions`;
  const askBrain = (secret: string): Promise<ProviderResponse> =>
    withTimeout(
      httpClient(io).post(route, { headers: { Authorization: `Bearer ${secret}` }, body: {} }),
      REQUEST_MS,
    );
  try {
    const response = await askBrain(`ixylor-check-${randomBytes(18).toString('base64url')}`);
    if (response.status === 401 && isRefusal(response.json()))
      io.out('Brain route rejected the invalid secret.');
    else problems.push(`Brain route did not return the SDK's 401 (HTTP ${response.status}).`);
  } catch {
    problems.push(`Could not verify the brain route at ${route}.`);
  }
  if (!options.verifyBrainSecret || problems.length > 0) return;
  try {
    const response = await askBrain(env.PERSONA_BRAIN_SECRET ?? '');
    const data = response.json();
    if (response.status !== 400 || !isRecord(data) || data.error !== 'invalid_request')
      throw new Error('Unexpected answer');
    io.out('Brain route accepted the configured secret.');
  } catch {
    problems.push('Could not verify the configured brain secret at the SDK route.');
  }
}

function isRefusal(data: unknown): boolean {
  return isRecord(data) && isRecord(data.detail) && data.detail.error === 'unauthorized';
}

/** Ask the first configured model for one word, through the same chain as in a call. */
async function checkBrain(io: Io): Promise<boolean> {
  const order = (io.env.PERSONA_BRAIN_ORDER ?? '').split(',').map((name) => name.trim());
  const [name = ''] = order;
  if (
    !order.every((entry) => BUILT_IN_BRAINS.includes(entry)) ||
    new Set(order).size !== order.length
  ) {
    io.err('Set PERSONA_BRAIN_ORDER to an ordered list of built-in brain names.');
    return false;
  }
  try {
    checkBrainEnv(order, io.env);
  } catch (error) {
    io.err((error as Error).message);
    return false;
  }
  const stop = new AbortController();
  try {
    const chain = new FallbackBrain({ [name]: createBuiltIn(name, io.env) }, [name], {
      holdBackWords: 0,
      exhaustedLine: '',
      logger: { log: () => undefined },
    });
    const context = new BrainContext({
      persona: parsePersona({
        name: 'check',
        prompt: 'Reply with only the word OK.',
        failover: {},
        providers: { anam: { avatarId: 'check', voiceId: 'check' } },
      }),
      sessionId: 'check',
      messages: [{ role: 'user', content: 'Test.' }],
      metadata: {},
      provider: 'anam',
      signal: stop.signal,
    });
    const begin = io.now();
    const firstWords = async (): Promise<string | null> => {
      for await (const text of chain.respond(context)) if (text.trim()) return text;
      return null;
    };
    const words = await withTimeout(firstWords(), BRAIN_MS);
    if (words !== null) {
      const took = Math.round(io.now() - begin);
      io.out(`Brain ${name} first tokens in ${took} ms: ${JSON.stringify(words.slice(0, 120))}`);
      return true;
    }
    io.err(`Brain ${name} returned no text.`);
  } catch (error) {
    // Only the kind of error: its message may hold keys or addresses.
    io.err(`Brain ${name} check failed (${errorClass(error)}).`);
  } finally {
    stop.abort();
  }
  return false;
}
