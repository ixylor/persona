/** `ixylor-persona setup`: register this deployment's brain with Anam and Tavus. */
import {
  envSettings,
  parseProviderOrder,
  readPersonas,
  resolveOrder,
  validateProviderOrder,
  voiceParityIssues,
} from '../config';
import { ConfigError } from '../errors';
import { HttpStatusError, resourceUrl, type HttpClient } from '../http';
import { brainModeOf, type Persona, type ProviderName, type TavusConfig } from '../persona';
import { PROVIDERS, SUPPORTED_PROVIDERS } from '../providers/registry';
import { PALS_URL, palPatch, TavusAdapter, type PalBody } from '../providers/tavus';
import { httpsMountUrl } from '../url';
import { isRecord } from '../validate';
import { waitForHealth } from './health';
import { CliError, httpClient, variable, type Io } from './io';
import { describeRefusal } from './redact';

const ANAM_LLMS_URL = 'https://api.anam.ai/v1/llms';
const NOTHING_TO_DO = 'Provider-hosted brain mode: setup is unnecessary.';

export interface SetupOptions {
  personas?: string | undefined;
  publicBaseUrl: string;
  prefix: string;
  /** Print the requests, with secrets masked, and send none. */
  dryRun: boolean;
  waitSeconds: number;
  /** Change what is registered already. */
  replace: boolean;
}

/** What setup found out before the first request. */
interface Plan {
  base: string;
  personas: Persona[];
  /** Providers that need this deployment's brain. */
  targets: ReadonlySet<ProviderName>;
  face: string;
  existingLlm: string | null;
  existingPal: string | null;
}

/** Turn a configuration problem into the message the command ends with. */
function orStop<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw error instanceof ConfigError ? new CliError(error.message) : error;
  }
}

/** Ids of resources that belong to the customer because a provider hosts the brain. */
function hostedIds(personas: readonly Persona[]): Record<ProviderName, Set<string>> {
  const hosted = { anam: new Set<string>(), tavus: new Set<string>() };
  for (const persona of personas) {
    const { anam, tavus } = persona.providers;
    if (anam && brainModeOf(persona, 'anam') === 'provider')
      for (const id of [anam.llmId, anam.personaId]) if (id) hosted.anam.add(id);
    if (tavus?.palId && brainModeOf(persona, 'tavus') === 'provider') hosted.tavus.add(tavus.palId);
  }
  return hosted;
}

/** The PAL a persona names itself, if this deployment's brain answers there. */
function ownPal(persona: Persona): { id: string; config: TavusConfig } | null {
  const { tavus } = persona.providers;
  if (
    !tavus?.palId ||
    !persona.failover.order?.includes('tavus') ||
    brainModeOf(persona, 'tavus') === 'provider'
  )
    return null;
  return { id: tavus.palId, config: tavus };
}

function plan(io: Io, options: SetupOptions): Plan | null {
  const { env } = io;
  const { dryRun, replace } = options;
  const settings = envSettings(env);
  const isHostedByDefault = settings.brainMode === 'provider';
  if (isHostedByDefault && !options.personas) return null;
  const base = orStop(() => httpsMountUrl(options.publicBaseUrl, options.prefix));
  if (!Number.isFinite(options.waitSeconds) || options.waitSeconds <= 0)
    throw new CliError('--wait-seconds must be a positive finite number');
  const order = orStop(() =>
    validateProviderOrder(
      settings.providerOrder === null ? null : parseProviderOrder(settings.providerOrder),
      null,
    ),
  );
  const hasKey = (name: ProviderName): boolean => variable(env, PROVIDERS[name].keyEnv) !== '';
  const configured = order.filter(hasKey);
  const missing = new Set<string>();
  const given: Persona[] = [];
  const warn = (message: string): void => {
    io.err(message);
  };

  const resolve = (parsed: Persona): Persona => {
    const persona: Persona =
      isHostedByDefault && parsed.brainMode === null
        ? { ...parsed, brainMode: 'provider' }
        : parsed;
    given.push(persona);
    if (dryRun) return resolveOrder(persona, order, null, warn);
    const explicit = persona.failover.order;
    if (explicit) {
      for (const name of explicit) if (!hasKey(name)) missing.add(PROVIDERS[name].keyEnv);
      return resolveOrder(persona, order, null, warn);
    }
    const candidates = order.filter((name) => persona.providers[name]);
    if (candidates.length && !candidates.some(hasKey)) {
      for (const name of candidates) missing.add(PROVIDERS[name].keyEnv);
      return persona;
    }
    // Compare voices only between providers this setup is for.
    const { anam, tavus } = persona.providers;
    const providers = {
      anam: configured.includes('anam') ? anam : null,
      tavus: configured.includes('tavus') ? tavus : null,
    };
    return resolveOrder({ ...persona, providers }, configured, null, warn);
  };
  const personas = orStop(() => (options.personas ? readPersonas(options.personas, resolve) : []));

  const targets = new Set(
    personas.flatMap((persona) =>
      (persona.failover.order ?? []).filter((name) => brainModeOf(persona, name) === 'sdk'),
    ),
  );
  if (!isHostedByDefault) for (const name of configured) targets.add(name);
  else if (targets.size === 0) return null;
  const isPreview = dryRun && !options.personas && configured.length === 0;
  if (isPreview) {
    for (const name of order) targets.add(name);
    const keys = order.map((name) => PROVIDERS[name].keyEnv).join(' or ');
    io.out(`No provider key is set: previewing every provider. Live setup needs ${keys}.`);
  }
  if (!dryRun) {
    if (targets.size === 0 && missing.size === 0)
      for (const name of order) missing.add(PROVIDERS[name].keyEnv);
    if (!variable(env, 'PERSONA_BRAIN_SECRET')) missing.add('PERSONA_BRAIN_SECRET');
  }
  const existingPal = env.TAVUS_PAL_ID ?? null;
  const existingLlm = env.ANAM_LLM_ID ?? null;
  const face =
    variable(env, 'TAVUS_DEFAULT_FACE_ID') ||
    (personas.find(({ failover }) => failover.order?.includes('tavus'))?.providers.tavus?.faceId ??
      (isPreview ? '<TAVUS_DEFAULT_FACE_ID>' : ''));
  if (targets.has('tavus') && (!existingPal || replace) && !face)
    missing.add('TAVUS_DEFAULT_FACE_ID');
  if (replace) checkReplacements(personas, hostedIds(given), { targets, existingLlm, existingPal });
  if (missing.size)
    throw new CliError(
      `Setup requires these environment variables: ${[...missing].sort().join(', ')}`,
    );
  return {
    base,
    personas,
    targets,
    face,
    existingLlm: existingLlm || null,
    existingPal: existingPal || null,
  };
}

/** Refuse to change one PAL in two ways, or anything that belongs to the customer. */
function checkReplacements(
  personas: readonly Persona[],
  hosted: Record<ProviderName, Set<string>>,
  registered: Pick<Plan, 'targets' | 'existingLlm' | 'existingPal'>,
): void {
  const { targets, existingLlm, existingPal } = registered;
  const settings = new Map<string, string>();
  for (const pal of personas.map(ownPal)) {
    if (!pal) continue;
    const wanted = JSON.stringify(pal.config);
    if (pal.id === existingPal || (settings.get(pal.id) ?? wanted) !== wanted)
      throw new CliError(`Conflicting setup settings for Tavus PAL '${pal.id}'.`);
    settings.set(pal.id, wanted);
  }
  const changes: [ProviderName, string | null][] = [
    ['anam', targets.has('anam') ? existingLlm : null],
    ['tavus', targets.has('tavus') ? existingPal : null],
    ...[...settings.keys()].map((id): [ProviderName, string] => ['tavus', id]),
  ];
  for (const [provider, id] of changes)
    if (id && hosted[provider].has(id))
      throw new CliError(
        `Setup refuses to replace ${provider} resource '${id}': a persona ` +
          'uses it as a provider-hosted resource.',
      );
}

/** Print how the voices compare, and stop when they can never be the same or a key is missing. */
function checkVoices(io: Io, personas: readonly Persona[]): void {
  const errors: string[] = [];
  for (const persona of personas) {
    for (const { level, message } of voiceParityIssues(persona)) {
      io.out(`${level.toUpperCase()} ${persona.name}: ${message}`);
      if (level === 'error') errors.push(`${persona.name}: ${message}`);
    }
    const name = persona.providers.tavus?.tts?.apiKeyEnv;
    if (name && !variable(io.env, name))
      errors.push(`${persona.name}: ${name} is not set (providers.tavus.tts)`);
  }
  if (errors.length) throw new CliError(`Setup stopped: ${errors.join('; ')}`);
}

/** Register the Anam LLM and the Tavus PALs, or print what would be sent. */
export async function setup(io: Io, options: SetupOptions): Promise<void> {
  const planned = plan(io, options);
  if (!planned) {
    io.out(NOTHING_TO_DO);
    return;
  }
  const { base, personas, targets, existingLlm, existingPal } = planned;
  checkVoices(io, personas);
  const { env } = io;
  try {
    if (!options.dryRun) await waitForHealth(io, base, options.waitSeconds);
    if (targets.has('anam')) {
      // One that is kept still calls the address and secret it was registered with.
      if (existingLlm && !options.replace)
        io.out(`ANAM_LLM_ID=${existingLlm} kept (set; pass --replace to update it)`);
      else await setupAnam(io, base, existingLlm, options.dryRun);
    }
    const tavus = new TavusAdapter({
      apiKey: variable(env, PROVIDERS.tavus.keyEnv),
      brainSecret: env.PERSONA_BRAIN_SECRET ?? '',
      callbackSecret: env.PERSONA_TAVUS_CALLBACK_SECRET ?? '',
      publicBaseUrl: options.publicBaseUrl,
      prefix: options.prefix,
      fetch: io.fetch,
      env,
    });
    for (const persona of personas) {
      const pal = ownPal(persona);
      if (!pal || pal.id === existingPal) continue;
      const label = `${persona.name} PAL_ID`;
      if (options.replace)
        await setupPal(io, tavus, tavus.palBody(pal.config, persona.name), pal.id, label, options);
      else io.out(`${label}=${pal.id} kept (in the persona file; pass --replace to update it)`);
    }
    if (targets.has('tavus')) {
      if (existingPal && !options.replace)
        io.out(`TAVUS_PAL_ID=${existingPal} kept (set; pass --replace to update it)`);
      else {
        const config: TavusConfig = {
          faceId: planned.face,
          palId: null,
          tts: null,
          perception: 'off',
          turnTakingPatience: 'medium',
          brain: null,
        };
        const body = tavus.palBody(config, 'ixylor-persona-deployment');
        await setupPal(io, tavus, body, existingPal, 'TAVUS_PAL_ID', options);
      }
    }
  } catch (error) {
    if (!(error instanceof HttpStatusError)) throw error;
    const voiceKeys = personas.map(({ providers }) => providers.tavus?.tts?.apiKeyEnv ?? '');
    const secretNames = [
      'PERSONA_BRAIN_SECRET',
      'PERSONA_TAVUS_CALLBACK_SECRET',
      ...SUPPORTED_PROVIDERS.map((name) => PROVIDERS[name].keyEnv),
      ...voiceKeys,
    ];
    const secrets = secretNames.flatMap((name) => [env[name] ?? '', variable(env, name)]);
    throw new CliError(describeRefusal(error, secrets), 2);
  }
}

function isSdkLlm(data: unknown): boolean {
  return (
    isRecord(data) &&
    data.modelName === 'ixylor-persona-brain' &&
    Array.isArray(data.urls) &&
    data.urls.some(
      (item) => isRecord(item) && typeof item.url === 'string' && item.url.endsWith('/brain'),
    )
  );
}

/** True when an LLM exists and was made by this SDK; false when it is gone. */
async function hasOurLlm(
  http: HttpClient,
  id: string,
  headers: Record<string, string>,
): Promise<boolean> {
  const response = await http.get(resourceUrl(ANAM_LLMS_URL, id), { headers });
  if (response.status === 404) return false;
  response.check();
  let data: unknown = null;
  try {
    data = response.json();
  } catch {
    // Not proven ours.
  }
  if (!isSdkLlm(data))
    throw new CliError(`Cannot replace Anam LLM '${id}': SDK ownership could not be verified`);
  return true;
}

async function setupAnam(
  io: Io,
  base: string,
  existing: string | null,
  isDryRun: boolean,
): Promise<void> {
  const body = {
    displayName: 'Ixylor Persona Brain',
    llmFormat: 'openai',
    urls: [{ url: `${base}/brain` }],
    modelName: 'ixylor-persona-brain',
    secret: io.env.PERSONA_BRAIN_SECRET ?? '',
  };
  if (isDryRun) {
    const request = existing
      ? `PUT ${resourceUrl(ANAM_LLMS_URL, existing)}`
      : `POST ${ANAM_LLMS_URL}`;
    io.out(`${request} ${JSON.stringify({ ...body, secret: '***' })}`);
    return;
  }
  const http = httpClient(io);
  const headers = { Authorization: `Bearer ${variable(io.env, PROVIDERS.anam.keyEnv)}` };
  if (existing && (await hasOurLlm(http, existing, headers))) {
    const response = await http.request('PUT', resourceUrl(ANAM_LLMS_URL, existing), {
      headers,
      body,
    });
    if (response.status !== 404) {
      response.check();
      io.out(`ANAM_LLM_ID=${existing} updated`);
      return;
    }
  }
  const data = (await http.post(ANAM_LLMS_URL, { headers, body })).check().json();
  if (!isRecord(data) || typeof data.id !== 'string' || !data.id)
    throw new CliError('Anam created an LLM but returned no id', 2);
  io.out(`ANAM_LLM_ID=${data.id}`);
}

async function setupPal(
  io: Io,
  tavus: TavusAdapter,
  body: PalBody,
  existing: string | null,
  label: string,
  { dryRun }: SetupOptions,
): Promise<void> {
  if (dryRun) {
    const layers = Object.fromEntries(
      Object.entries(body.layers).map(([name, layer]) => [
        name,
        'api_key' in layer ? { ...layer, api_key: '***' } : layer,
      ]),
    );
    const masked = { ...body, layers };
    io.out(
      existing
        ? `PATCH ${resourceUrl(PALS_URL, existing)} ${JSON.stringify(palPatch(masked))}`
        : `POST ${PALS_URL} ${JSON.stringify(masked)}`,
    );
    return;
  }
  try {
    if (existing && (await tavus.updatePal(existing, body))) {
      io.out(`${label}=${existing} updated`);
      return;
    }
  } catch (error) {
    throw error instanceof ConfigError ? new CliError(error.message) : error;
  }
  io.out(`${label}=${await tavus.createPal(body)}`);
}
