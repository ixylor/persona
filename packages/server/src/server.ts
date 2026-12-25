/** The server: personas, calls and the HTTP routes behind one object. */
import { randomBytes, randomUUID } from 'node:crypto';
import { abortable, settledWithin, withTimeout } from './async';
import { handleBrain } from './brain';
import { detached } from './brain';
import { BrainRuns } from './brain-runs';
import { FallbackBrain, type FallbackOptions } from './brains/fallback';
import { BUILT_IN_BRAINS, brainsFromEnv, checkBuiltInOrder } from './brains/registry';
import type { Brain, LLMAdapter } from './brains/types';
import { CallState } from './call-state';
import { AnamClaims } from './calls/claims';
import { CallCore, type Timings } from './calls/core';
import { CallEndings } from './calls/endings';
import { Failovers } from './calls/failovers';
import { Heartbeats, spokenLine } from './calls/heartbeats';
import { CallLimits } from './calls/limits';
import { PushToTalk } from './calls/push-to-talk';
import { CallStarts } from './calls/starts';
import type { StopResult } from './calls/stops';
import { Sweeper } from './calls/sweeper';
import { Translator } from './calls/translator';
import { TavusWebhooks } from './calls/webhooks';
import {
  envSettings,
  fieldOf,
  parsePersona,
  parseProviderOrder,
  readPersonas,
  resolveOrder,
  validateProviderOrder,
  type Env,
  type PersonaSource,
} from './config';
import { ConfigError, PersonaConfigError, SessionStartError } from './errors';
import type { EventHook, TranscriptHook } from './generation';
import { HOOK_TIMEOUT_MS, HookDispatcher } from './hooks';
import type { Fetch } from './http';
import { consoleLogger, logEvent, type Logger, type LogLevel } from './logging';
import { isSessionId } from './marker';
import {
  addSeconds,
  newSession,
  sessionEvent,
  systemClock,
  type Clock,
  type RunningSession,
  type SessionGrant,
} from './models';
import {
  brainModeOf,
  resolvedOrder,
  usesSdkBrain,
  type BrainMode,
  type InputMode,
  type Persona,
  type ProviderName,
} from './persona';
import {
  brainError,
  Preflight,
  type CheckLevel,
  type PreflightBrain,
  type ValidationReport,
} from './preflight';
import { AnamAdapter } from './providers/anam';
import type { ProviderAdapter } from './providers/base';
import { isProviderName, PROVIDERS, SUPPORTED_PROVIDERS } from './providers/registry';
import { CALLBACK_SECRET_MAX_BYTES, TavusAdapter } from './providers/tavus';
import { hashToken, Routes, type RequestInfo } from './routes';
import { InMemoryStore, isPalStore, type SessionStore } from './store';
import { mountUrl } from './url';
import { isPlainObject, snakeCase, without } from './validate';

const MAX_METADATA_BYTES = 8192;
/** Longest reason an application can give for an end; longer ones are cut, never refused. */
const MAX_REASON_CHARS = 200;

/**
 * Decides who may start a call through `POST /sessions`. Return what your brain should know about
 * the user, with `user_id` for the limit per user, or `null` to refuse. Throw {@link HttpError} or
 * a `Response` to refuse with your own answer.
 */
export type Authorize = (
  request: Request,
  info: RequestInfo,
) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;

export interface PersonaServerOptions {
  /** Personas for the SDK's own start route: a file or folder, or a list. */
  personas?: PersonaSource;
  /** Finds a persona that is not registered. A result is kept for later calls. */
  personaLoader?: (name: string) => Promise<Persona | Record<string, unknown> | null>;
  /** Your own function that writes the replies. Give either this or `brains`. */
  brain?: Brain;
  /** Built-in models or your own functions by name, tried one after the other. */
  brains?: Readonly<Record<string, LLMAdapter | Brain>>;
  /** Order of `brains`. Default: Azure, Anthropic, Google, then the others as given. */
  brainOrder?: readonly string[];
  /** Options for the chain made from `brains`. */
  brainOptions?: FallbackOptions;
  /** Longest wait for the first text of a reply. */
  brainFirstTokenTimeoutSeconds?: number | null;
  /** Longest wait between two pieces of a reply. */
  brainIdleTimeoutSeconds?: number | null;
  /** Default for personas: `sdk` (this server answers) or `provider`. */
  brainMode?: BrainMode;
  /** Public HTTPS address of this server, for the providers. */
  publicBaseUrl?: string | null;
  anamApiKey?: string | null;
  tavusApiKey?: string | null;
  /** Order for personas without one. Default: Anam, then Tavus, if configured. */
  providerOrder?: readonly string[] | null;
  /** Secret the providers send with each request for a reply. */
  brainSecret?: string | null;
  /** Verifies Tavus webhooks. */
  tavusCallbackSecret?: string | null;
  /** Custom LLM registered with `ixylor-persona setup`. */
  anamLlmId?: string | null;
  /** PAL for personas without their own. */
  tavusPalId?: string | null;
  /** Narrows Anam listings to the calls of one API key. */
  anamApiKeyId?: string | null;
  /** Default: sessions in memory. */
  store?: SessionStore;
  /** Receives every user turn and every complete reply. */
  onTranscript?: TranscriptHook;
  /** Receives the events of all calls. */
  onSessionEvent?: EventHook;
  authorize?: Authorize;
  /** Path below which the routes are mounted. Default: `/persona`. */
  prefix?: string;
  /** Replaces `fetch` for requests to the providers. */
  fetch?: Fetch;
  /** Replaces the built-in providers, for example in tests. */
  adapters?: Partial<Record<ProviderName, ProviderAdapter>>;
  /** Interval of keepalive comments while a provider waits for text. Default: 10. */
  brainKeepaliveSeconds?: number;
  /** Age of the last heartbeat after which a provider is stopped. Default: 30. */
  heartbeatTimeoutSeconds?: number;
  /** How long a call then waits for its browser to come back. Default: 60; 0 ends it at once. */
  reconnectSeconds?: number;
  /** Provider calls that may run, and cost money, at the same time. Default: 3. */
  maxConcurrentSessions?: number;
  /** Manual switches per call. Default: 3. */
  maxSwitchesPerSession?: number;
  /** Calls one user may have at the same time. Default: no limit. */
  maxSessionsPerUser?: number | null;
  /** Make Tavus conversations that cannot connect. */
  devMode?: boolean;
  /** Receives all log entries, in place of `logLevel` and `logJson`. */
  logger?: Logger;
  /** Least level written to standard error. Default: `warn`. */
  logLevel?: LogLevel;
  /** Write the logs as JSON lines. */
  logJson?: boolean;
  clock?: Clock;
  /** Time limit for the checks with each provider before a call. Default: 8. */
  preflightTimeoutSeconds?: number;
}

export interface CreateSessionOptions {
  /** JSON object of at most 8192 bytes. Your brain gets it as untrusted data. */
  metadata?: Record<string, unknown>;
  /** Id of the user from your own login, for the limit per user. */
  userId?: string;
  /** Default: the persona's setting. */
  inputMode?: InputMode;
  /** How much is checked first. Default: `ids`. */
  check?: CheckLevel;
  /** Gives the start up when it aborts, for example the signal of the browser's request. */
  signal?: AbortSignal;
}

function inputError(field: string, message: string): SessionStartError {
  return new SessionStartError('invalid_session_input', message, { field });
}

function isJson(value: unknown): boolean {
  if (value === null || ['string', 'boolean', 'undefined'].includes(typeof value)) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => item !== undefined && isJson(item));
  return isPlainObject(value) && Object.values(value).every(isJson);
}

/** A detached copy of the metadata of a call, without the reserved key `auth`. */
function checkedMetadata(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw inputError('metadata', 'Metadata must be a JSON object.');
  let encoded: string;
  try {
    if (!isJson(value)) throw new TypeError('not JSON');
    encoded = JSON.stringify(value);
  } catch {
    // Also for data that contains itself.
    throw inputError('metadata', 'Metadata must contain valid JSON values.');
  }
  if (Buffer.byteLength(encoded) > MAX_METADATA_BYTES)
    throw inputError('metadata', `Metadata must fit in ${MAX_METADATA_BYTES} bytes of UTF-8 JSON.`);
  return without(JSON.parse(encoded) as Record<string, unknown>, 'auth');
}

function checkedInputMode(value: unknown): InputMode | null {
  if (value === undefined || value === null) return null;
  if (value !== 'hands_free' && value !== 'push_to_talk')
    throw inputError('input_mode', 'Unknown input mode.');
  return value;
}

interface SecretProblem {
  option: 'brainSecret' | 'tavusCallbackSecret';
  problem: string;
}

/** What is wrong with the secrets, if anything. */
export function secretProblem(
  secrets: { brain: string; callback: string },
  needs: { brain: boolean; callback: boolean },
): SecretProblem | null {
  if (needs.brain && !secrets.brain.trim())
    return { option: 'brainSecret', problem: 'must be a non-empty secret' };
  if (needs.callback && !secrets.callback.trim())
    return { option: 'tavusCallbackSecret', problem: 'is required when Tavus is configured' };
  if (Buffer.byteLength(secrets.callback) > CALLBACK_SECRET_MAX_BYTES)
    return {
      option: 'tavusCallbackSecret',
      problem: `must be 1..${CALLBACK_SECRET_MAX_BYTES} UTF-8 bytes`,
    };
  return null;
}

function checkNumber(name: string, value: number, isValid: boolean, rule: string): void {
  if (!Number.isFinite(value) || !isValid) throw new ConfigError(`${name} must be ${rule}`);
}

/** A callback as a user of the class calls it: sync or async, and safe to call. */
type Closable = { close?: () => Promise<void> | void; ready?: () => Promise<void> };

/**
 * The SDK's server. Give `fetch` the requests below `prefix`, or use an adapter for your
 * framework, and call `start()` before and `stop()` after.
 *
 * Run one process: the limits, running replies and push-to-talk turns are kept in it.
 */
export class PersonaServer {
  readonly store: SessionStore;
  /** Path below which the routes are mounted. */
  readonly prefix: string;
  /** @internal The parts that handle calls, for tests. */
  readonly calls: {
    readonly core: CallCore;
    readonly limits: CallLimits;
    readonly endings: CallEndings;
    readonly starts: CallStarts;
    readonly heartbeats: Heartbeats;
    readonly sweeper: Sweeper;
    readonly pushToTalk: PushToTalk;
  };
  private readonly registered = new Map<string, Persona>();
  private readonly personaLoader: PersonaServerOptions['personaLoader'];
  private readonly brain: Brain | null;
  private readonly brainNames: ReadonlySet<string>;
  /** Everything that writes replies and may have to be closed. */
  private readonly brainClients: ReadonlySet<unknown>;
  /** Set when the models were read from the environment. */
  private brainEnv: Env | null = null;
  private readonly defaultBrainMode: BrainMode;
  private readonly available: ReadonlySet<string>;
  private readonly defaultOrder: ProviderName[];
  private readonly hasRealProviders: boolean;
  private readonly settings: {
    publicBaseUrl: string;
    brainSecret: string;
    callbackSecret: string;
    anamLlmId: string | null;
    tavusPalId: string | null;
  };
  private readonly logger: Logger;
  private readonly preflight: Preflight;
  private readonly translator: Translator;
  private readonly routes: Routes;
  private starting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private isRunning = false;
  /** Starts that may not be in the store yet, which `stop()` has to wait for. */
  private readonly admissions = new Set<Promise<unknown>>();
  private hasLoggedNotStarted = false;
  private readonly warnings = new Set<string>();

  constructor(options: PersonaServerOptions = {}) {
    const clock = options.clock ?? systemClock;
    this.logger =
      options.logger ??
      consoleLogger({
        level: options.logLevel ?? (options.logJson ? 'info' : 'warn'),
        json: options.logJson ?? false,
      });
    this.prefix = checkedPrefix(options.prefix ?? '/persona');
    this.settings = {
      publicBaseUrl: options.publicBaseUrl ?? '',
      brainSecret: options.brainSecret ?? '',
      callbackSecret: options.tavusCallbackSecret ?? '',
      anamLlmId: options.anamLlmId ?? null,
      tavusPalId: options.tavusPalId ?? null,
    };
    const brainMode: string = options.brainMode ?? 'sdk';
    if (brainMode !== 'sdk' && brainMode !== 'provider')
      throw new ConfigError('brainMode must be "sdk" or "provider"');
    this.defaultBrainMode = brainMode;

    this.hasRealProviders = options.adapters === undefined;
    const keys = { anam: options.anamApiKey, tavus: options.tavusApiKey };
    const adapters: Record<string, ProviderAdapter | undefined> | undefined = options.adapters;
    this.available = new Set(
      adapters
        ? Object.entries(adapters).flatMap(([name, adapter]) => (adapter ? [name] : []))
        : SUPPORTED_PROVIDERS.filter((name) => keys[name]),
    );
    this.defaultOrder = validateProviderOrder(options.providerOrder, this.available);
    this.store = options.store ?? new InMemoryStore({ clock });

    this.brain = this.chooseBrain(options);
    this.brainNames = new Set(Object.keys(options.brains ?? {}));
    this.brainClients = new Set<unknown>(
      options.brains ? Object.values(options.brains) : [this.brain],
    );
    this.personaLoader = options.personaLoader;
    checkOptions(options);
    this.checkDeployment();

    const providers = adapters
      ? new Map(Object.entries(adapters) as [ProviderName, ProviderAdapter][])
      : this.builtInProviders(options, clock);
    const core = new CallCore({
      store: this.store,
      clock,
      logger: this.logger,
      hooks: new HookDispatcher(this.logger),
      adapters: providers,
      state: new CallState(new BrainRuns()),
      limits: {
        maxConcurrentSessions: options.maxConcurrentSessions ?? 3,
        maxSwitchesPerSession: options.maxSwitchesPerSession ?? 3,
        maxSessionsPerUser: options.maxSessionsPerUser ?? null,
        heartbeatTimeoutSeconds: options.heartbeatTimeoutSeconds ?? 30,
        reconnectSeconds: options.reconnectSeconds ?? 60,
      },
      onEvent: options.onSessionEvent ?? null,
      onTranscript: options.onTranscript ?? null,
    });
    const limits = new CallLimits(core);
    const endings = new CallEndings(core);
    const starts = new CallStarts(core, limits, endings);
    const heartbeats = new Heartbeats(core, endings);
    const pushToTalk = new PushToTalk(core);
    const sweeper = new Sweeper(core, endings);
    this.calls = { core, limits, endings, starts, heartbeats, sweeper, pushToTalk };
    this.translator = new Translator(core, this.brain);
    this.preflight = new Preflight(
      clock,
      (options.preflightTimeoutSeconds ?? 8) * 1000,
      mountUrl(this.settings.publicBaseUrl, this.prefix),
      this.logger,
    );
    this.routes = new Routes({
      prefix: this.prefix,
      core,
      endings,
      heartbeats,
      pushToTalk,
      failovers: new Failovers(core, starts, endings),
      claims: new AnamClaims(core, endings.stops),
      webhooks: new TavusWebhooks(core, this.settings.callbackSecret),
      brainSecret: this.settings.brainSecret,
      answer: this.brain ? (body, gone) => this.answer(body, gone) : null,
      authorize: options.authorize ?? null,
      requireStarted: () => {
        this.requireStarted();
      },
      checkMetadata: checkedMetadata,
      checkInputMode: checkedInputMode,
      findPersona: (name) => this.findPersona(name),
      create: (persona, { metadata, auth, inputMode, signal }) =>
        this.createChecked(
          persona,
          { metadata, auth: auth && detached(auth), inputMode, signal },
          'ids',
        ),
    });
    this.brainTimeouts = {
      firstTokenTimeoutMs: toMs(options.brainFirstTokenTimeoutSeconds),
      idleTimeoutMs: toMs(options.brainIdleTimeoutSeconds),
      keepaliveMs: (options.brainKeepaliveSeconds ?? 10) * 1000,
    };
    for (const persona of readPersonas(
      options.personas ?? [],
      (persona) => this.prepared(persona),
      this.injected,
      () => {
        logEvent(this.logger, 'warn', 'persona.tavus_pal_settings_ignored', { provider: 'tavus' });
      },
    ))
      this.registered.set(persona.name, persona);
    if (!options.authorize && this.hasRealProviders && this.available.size > 0)
      logEvent(this.logger, 'warn', 'security.authorize_missing');
    if (options.devMode) logEvent(this.logger, 'warn', 'dev_mode.enabled', { provider: 'tavus' });
  }

  private readonly brainTimeouts: {
    firstTokenTimeoutMs: number | null;
    idleTimeoutMs: number | null;
    keepaliveMs: number;
  };

  /**
   * Make a server from environment variables; options given here win.
   *
   * `PERSONA_PROVIDER_ORDER` and `PERSONA_BRAIN_ORDER` are lists of names with commas. Without a
   * `brain`, the second one loads the built-in models.
   */
  static fromEnv(options: PersonaServerOptions = {}, env: Env = process.env): PersonaServer {
    const given = envSettings(env);
    const settings: PersonaServerOptions = {
      ...given,
      brainMode: (given.brainMode ?? 'sdk') as BrainMode,
      providerOrder:
        options.providerOrder === undefined && given.providerOrder !== null
          ? parseProviderOrder(given.providerOrder)
          : null,
      ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)),
    };
    const isSdk = settings.brainMode === 'sdk';
    if (isSdk && (!settings.publicBaseUrl || !settings.brainSecret))
      throw new ConfigError('PERSONA_PUBLIC_BASE_URL and PERSONA_BRAIN_SECRET are required');
    for (const name of [
      'brainFirstTokenTimeoutSeconds',
      'brainIdleTimeoutSeconds',
      'reconnectSeconds',
    ] as const) {
      const variable = `PERSONA_${snakeCase(name).toUpperCase()}`;
      const value = env[variable];
      if (options[name] !== undefined || value === undefined) continue;
      if (!value.trim() || Number.isNaN(Number(value)))
        throw new ConfigError(`${variable} must be a number`);
      settings[name] = Number(value);
    }
    // A server for provider-hosted models loads its own only when an order asks for them.
    const listed = env.PERSONA_BRAIN_ORDER;
    const usesModels =
      !options.brain &&
      (isSdk || options.brains || options.brainOrder !== undefined || listed !== undefined);
    let brainEnv: Env | null = null;
    if (usesModels) {
      if (listed !== undefined && options.brainOrder === undefined) {
        settings.brainOrder = listed.split(',').map((name) => name.trim());
        if (settings.brainOrder.includes(''))
          throw new ConfigError('brain_order: empty entry in PERSONA_BRAIN_ORDER');
      }
      if (!options.brains && settings.brainOrder) {
        checkBuiltInOrder(settings.brainOrder, env);
        settings.brains = brainsFromEnv(env);
        brainEnv = env;
      }
      if (env.PERSONA_BRAIN_EXHAUSTED_LINE !== undefined)
        settings.brainOptions = {
          exhaustedLine: env.PERSONA_BRAIN_EXHAUSTED_LINE,
          ...options.brainOptions,
        };
    }
    const server = new PersonaServer(settings);
    server.brainEnv = brainEnv;
    return server;
  }

  /** The personas the SDK's own start route offers, by name. */
  get personas(): ReadonlyMap<string, Persona> {
    return this.registered;
  }

  private chooseBrain(options: PersonaServerOptions): Brain | null {
    const { brain, brains, brainOrder } = options;
    if (brains) {
      if (brain) throw new ConfigError('brain and brains are mutually exclusive');
      const names = Object.keys(brains);
      const order = brainOrder ?? [
        ...BUILT_IN_BRAINS.filter((name) => names.includes(name)),
        ...names.filter((name) => !BUILT_IN_BRAINS.includes(name)),
      ];
      return new FallbackBrain(brains, order, { logger: this.logger, ...options.brainOptions });
    }
    if (!brain && this.defaultBrainMode === 'sdk')
      throw new ConfigError('One of brain or brains is required');
    return brain ?? null;
  }

  private checkDeployment(): void {
    const { publicBaseUrl, brainSecret, callbackSecret } = this.settings;
    const isSdk = this.defaultBrainMode === 'sdk';
    if (isSdk && !publicBaseUrl.trim())
      throw new ConfigError('publicBaseUrl is required for SDK brain mode');
    const issue = secretProblem(
      { brain: brainSecret, callback: callbackSecret },
      { brain: isSdk, callback: isSdk && this.hasRealProviders && this.available.has('tavus') },
    );
    if (issue) throw new ConfigError(`${issue.option} ${issue.problem}`);
  }

  private builtInProviders(
    options: PersonaServerOptions,
    clock: Clock,
  ): Map<ProviderName, ProviderAdapter> {
    const providers = new Map<ProviderName, ProviderAdapter>();
    const { settings, store } = this;
    const http = options.fetch ? { fetch: options.fetch } : {};
    if (options.anamApiKey)
      providers.set(
        'anam',
        new AnamAdapter({
          apiKey: options.anamApiKey,
          llmId: settings.anamLlmId,
          apiKeyId: options.anamApiKeyId ?? null,
          ...http,
        }),
      );
    if (options.tavusApiKey)
      providers.set(
        'tavus',
        new TavusAdapter({
          apiKey: options.tavusApiKey,
          brainSecret: settings.brainSecret,
          callbackSecret: settings.callbackSecret,
          publicBaseUrl: settings.publicBaseUrl,
          prefix: this.prefix,
          devMode: options.devMode ?? false,
          defaultPalId: settings.tavusPalId,
          palStore: isPalStore(store) ? store : new InMemoryStore({ clock }),
          clock,
          logger: this.logger,
          ...http,
        }),
      );
    return providers;
  }

  /** Names of providers that exist only as injected adapters. */
  private get injected(): ReadonlySet<string> {
    return new Set([...this.available].filter((name) => !isProviderName(name)));
  }

  /** Check a persona for the registry, and detach it from the caller's data. */
  private prepared(persona: Persona): Persona {
    const resolved = this.resolved(persona);
    try {
      this.checkReadiness(resolved);
    } catch (error) {
      if (!(error instanceof SessionStartError)) throw error;
      throw new ConfigError(`persona ${resolved.name}: ${error.message}`, { cause: error });
    }
    return copied(resolved);
  }

  private resolved(persona: Persona): Persona {
    return resolveOrder(
      { ...persona, brainMode: persona.brainMode ?? this.defaultBrainMode },
      this.defaultOrder,
      this.available,
      (message) => {
        // Every call checks its persona again: say each thing once.
        if (this.warnings.has(message)) return;
        this.warnings.add(message);
        process.emitWarning(message, 'PersonaWarning');
      },
    );
  }

  /** Throw unless this server has everything the persona needs. */
  private checkReadiness(persona: Persona): void {
    const order = resolvedOrder(persona);
    if (usesSdkBrain(persona)) {
      const { publicBaseUrl, brainSecret, callbackSecret } = this.settings;
      const unknown = persona.brain.order?.find((name) => !this.brainNames.has(name));
      if (unknown !== undefined) throw brainError(unknown);
      if (!this.brain) throw brainError(null);
      if (!publicBaseUrl.trim())
        throw new PersonaConfigError('public_base_url', 'SDK brain mode requires a public URL.');
      const issue = secretProblem(
        { brain: brainSecret, callback: callbackSecret },
        {
          brain: true,
          callback:
            this.hasRealProviders &&
            order.includes('tavus') &&
            brainModeOf(persona, 'tavus') === 'sdk',
        },
      );
      if (issue) {
        const field = snakeCase(issue.option);
        throw new PersonaConfigError(field, `${field} ${issue.problem}`);
      }
      if (!persona.prompt && this.needsPrompt(persona))
        throw new PersonaConfigError('prompt', 'SDK brain mode requires a prompt.');
    }
    if (!this.hasRealProviders) return;
    for (const provider of order) {
      try {
        PROVIDERS[provider].checkReadiness(persona, this.settings);
      } catch (error) {
        if (!(error instanceof ConfigError)) throw error;
        const field = fieldOf(error.message);
        throw new PersonaConfigError(
          field === 'anam_llm_id' ? 'ANAM_LLM_ID' : field,
          error.message,
          provider,
        );
      }
    }
  }

  /** Built-in models use the persona's prompt. Your own function may bring its instructions. */
  private needsPrompt(persona: Persona): boolean {
    const { brain } = this;
    return (
      brain instanceof FallbackBrain &&
      brain.modelsIn(persona.brain.order ?? brain.order).length > 0
    );
  }

  /** Check and register a persona for new calls, in place of any with the same name. */
  setPersona(persona: Persona | Record<string, unknown>): Persona {
    const prepared = this.prepared(parsePersona(persona, this.injected));
    this.registered.set(prepared.name, prepared);
    return copied(prepared);
  }

  /** Remove a registered persona; true when it existed. */
  removePersona(name: string): boolean {
    return this.registered.delete(name);
  }

  private async findPersona(name: string): Promise<Persona | null> {
    const registered = this.registered.get(name);
    if (registered) return this.snapshot(registered);
    if (!this.personaLoader) return null;
    const loaded = await withTimeout(this.personaLoader(name), HOOK_TIMEOUT_MS);
    // Another request or your own code may have registered it meanwhile.
    const current = this.registered.get(name);
    if (current) return this.snapshot(current);
    if (loaded === null) return null;
    let persona: Persona;
    try {
      persona = parsePersona(loaded, this.injected);
    } catch (error) {
      // Not the caller's fault, so not an error about the caller's input.
      throw new ConfigError('The persona loader returned an invalid persona', { cause: error });
    }
    if (persona.name !== name)
      throw new ConfigError('The persona loader returned a different name');
    const prepared = this.snapshot(persona);
    this.registered.set(name, copied(prepared));
    return prepared;
  }

  /** A checked copy of a persona for one call. Throws {@link SessionStartError}. */
  private snapshot(persona: Persona): Persona {
    const parsed = copied(parsePersona(persona, this.injected));
    let resolved: Persona;
    try {
      resolved = this.resolved(parsed);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      throw new PersonaConfigError(fieldOf(error.message), error.message);
    }
    this.checkReadiness(resolved);
    return resolved;
  }

  private get preflightBrain(): PreflightBrain {
    return { brain: this.brain, env: this.brainEnv };
  }

  /**
   * Check a persona and its providers without starting a paid call. Throws
   * {@link SessionStartError} when something is wrong.
   */
  async validatePersona(persona: Persona, check: CheckLevel = 'ids'): Promise<ValidationReport> {
    const { adapters } = this.calls.core;
    const prepared = this.snapshot(checkedPersona(persona, check));
    const { report } = await this.preflight.run(prepared, check, adapters, this.preflightBrain);
    return report;
  }

  /**
   * Check a persona and start a call with it, from your own endpoint. Return the grant to the
   * browser as JSON. Throws {@link SessionStartError}, whose `toJSON()` is a safe answer.
   */
  async createSession(persona: Persona, options: CreateSessionOptions = {}): Promise<SessionGrant> {
    const { userId, signal, check = 'ids' } = options;
    const inputMode = checkedInputMode(options.inputMode);
    if (
      userId !== undefined &&
      (typeof userId !== 'string' || !userId.trim() || userId.length > 256)
    )
      throw inputError('user_id', 'Expected a nonblank user ID up to 256 characters.');
    return this.createChecked(
      this.snapshot(checkedPersona(persona, check)),
      {
        metadata: checkedMetadata(options.metadata),
        auth: userId === undefined ? null : { user_id: userId },
        inputMode,
        ...(signal ? { signal } : {}),
      },
      check,
    );
  }

  private async createChecked(
    persona: Persona,
    request: {
      metadata: Record<string, unknown>;
      auth: Record<string, unknown> | null;
      inputMode: InputMode | null;
      signal?: AbortSignal;
    },
    check: CheckLevel,
  ): Promise<SessionGrant> {
    this.requireStarted();
    const { core, limits, starts } = this.calls;
    const { signal } = request;
    const token = randomBytes(32).toString('base64url');
    const now = core.clock();
    const [provider] = resolvedOrder(persona);
    if (!provider) throw new Error('The persona has no provider');
    const session = newSession({
      id: `ps_${randomUUID().replaceAll('-', '').slice(0, 26)}`,
      persona,
      provider,
      metadata: request.metadata,
      auth: request.auth,
      status: 'starting',
      clientTokenHash: hashToken(token),
      inputMode: request.inputMode ?? persona.input.mode,
      createdAt: now,
      lastHeartbeatAt: now,
    });
    return core.hold(session.id, async () => {
      const admission = limits.admit(session);
      this.admissions.add(admission);
      const refused = await admission.finally(() => this.admissions.delete(admission));
      if (refused)
        throw new SessionStartError(refused, 'The session limit was reached.', {
          httpStatus: 429,
        });
      core.log('info', 'session.created', session);
      try {
        const { report, runtimePalId } = await abortable(
          this.preflight.run(persona, check, core.adapters, this.preflightBrain),
          signal,
        );
        persona.failover.order = report.providers;
        // Keep the checked PAL for a later failover of this call.
        if (runtimePalId !== null && persona.providers.tavus)
          persona.providers.tavus.palId = runtimePalId;
        await abortable(this.translator.translateLines(session), signal);
        session.deadlineAt = addSeconds(core.clock(), persona.maxSessionSeconds);
        const grant = await starts.startFirst(session, report.providers, token, signal);
        core.notify(session.id, sessionEvent('started'));
        return grant;
      } catch (error) {
        // The browser never got a token. An attempt that may still run stays tracked.
        await starts.endFailedStart(session);
        throw error;
      }
    });
  }

  /**
   * The calls that may still cost money: running ones, and ended ones whose provider is not
   * stopped yet. It does not check who asks, so protect every endpoint that shows them.
   */
  async listSessions(): Promise<RunningSession[]> {
    return (await this.store.listActive()).map((session) => ({
      sessionId: session.id,
      userId: typeof session.auth?.user_id === 'string' ? session.auth.user_id : null,
      persona: session.persona.name,
      provider: session.provider,
      status: session.status,
      startedAt: session.createdAt,
      deadlineAt: session.deadlineAt,
      stopPending: session.needsCleanup,
    }));
  }

  /**
   * End a call, just as its browser would, and stop its provider.
   *
   * Returns `confirmed` once the provider is stopped, `pending` while the server keeps trying, or
   * `null` when it has no such call. Safe to repeat. `reason` appears in the logs and in what the
   * call's own browser can read. It does not check who asks.
   */
  async endSession(
    sessionId: string,
    options: { reason?: string } = {},
  ): Promise<StopResult | null> {
    const reason = (options.reason ?? 'ended').slice(0, MAX_REASON_CHARS);
    const ended = this.calls.endings.endById(sessionId, reason);
    this.calls.core.background(ended);
    return ended;
  }

  /**
   * Have the avatar of a running call say exactly these words, without asking the LLM.
   *
   * True once they wait for the call's browser, which has them said when nobody else speaks;
   * `onTranscript` reports them afterwards. False when the call is over, when 8 lines wait already
   * or when the browser's SDK is older than 0.4.5. Throws for an empty text or one above 1,000
   * characters. It does not check who asks.
   */
  async say(sessionId: string, text: string): Promise<boolean> {
    const line = spokenLine(text);
    return isSessionId(sessionId) && (await this.calls.heartbeats.say(sessionId, line));
  }

  /** True when a request is below the mount prefix. */
  handles(request: Request): boolean {
    return this.routes.pathOf(request) !== null;
  }

  /** Answer an HTTP request. Never throws; `404` for a path that is not the SDK's. */
  async fetch(request: Request, info: RequestInfo = {}): Promise<Response> {
    return this.routes.handle(request, info);
  }

  /** @internal Answer a provider's request that is already known to be genuine. */
  async answer(body: unknown, gone: AbortSignal): Promise<Response> {
    const { core, pushToTalk } = this.calls;
    const { firstTokenTimeoutMs, idleTimeoutMs, keepaliveMs } = this.brainTimeouts;
    if (!this.brain) throw new Error('This server has no brain');
    return handleBrain(body, gone, {
      brain: this.brain,
      store: this.store,
      hooks: core.hooks,
      logger: this.logger,
      onTranscript: core.onTranscript,
      onEvent: core.onEvent,
      runs: core.state.runs,
      hold: core.hold,
      consumeCommit: (sessionId, hash) => pushToTalk.consume(sessionId, hash),
      firstTokenTimeoutMs,
      idleTimeoutMs,
      keepaliveMs,
    });
  }

  private requireStarted(): void {
    if (this.isRunning) return;
    const message = 'Call "await server.start()" before the first call starts.';
    if (!this.hasLoggedNotStarted) {
      this.hasLoggedNotStarted = true;
      logEvent(this.logger, 'error', 'server.not_started');
    }
    throw new SessionStartError('server_not_started', message, { httpStatus: 503 });
  }

  /** Run one pass of the watchdog and the sweeper now. */
  async sweep(): Promise<void> {
    await this.calls.sweeper.sweep();
  }

  /**
   * Check the models, clean up what an earlier run left behind and start the watchdog. Await it
   * before you accept requests.
   */
  /** True once {@link stop} was called: this server cannot start again. */
  get isStopped(): boolean {
    return this.stopping !== null;
  }

  start(): Promise<void> {
    if (this.stopping)
      return Promise.reject(new Error('This server was stopped. Create a new PersonaServer.'));
    this.starting ??= this.startNow().catch((error: unknown) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }

  private async startNow(): Promise<void> {
    for (const client of this.brainClients) await (client as Closable | null)?.ready?.();
    for (const persona of this.registered.values()) this.warnAboutHostedPrompt(persona);
    const { core, sweeper } = this.calls;
    try {
      await withTimeout(sweeper.sweepProviders(), core.timings.initialSweepMs);
    } catch (error) {
      core.logFailure('sweeper.initial.failed', error);
    }
    if (core.closing.signal.aborted) return;
    this.isRunning = true;
    void this.repeat(() => sweeper.sweepSessions());
    void this.repeat(() => sweeper.discover());
  }

  private warnAboutHostedPrompt(persona: Persona): void {
    const { anam } = persona.providers;
    if (
      anam &&
      persona.failover.order?.includes('anam') &&
      usesSdkBrain(persona) &&
      brainModeOf(persona, 'anam') === 'provider' &&
      !anam.personaId &&
      !anam.promptOverride
    )
      // Its prompt was written for this server's brain, and goes to Anam as well.
      logEvent(this.logger, 'warn', 'security.hosted_anam_prompt');
  }

  /** Repeat work until the server stops. A pass that fails never ends the repetition. */
  private async repeat(work: () => Promise<void>): Promise<void> {
    const { core } = this.calls;
    while (await this.pause(core.timings.sweepIntervalMs)) {
      try {
        await work();
      } catch (error) {
        core.logFailure('cost_safety.pass.failed', error);
      }
    }
  }

  /** Wait without keeping the process alive; false when the server stops. */
  private pause(ms: number): Promise<boolean> {
    const { signal } = this.calls.core.closing;
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve(false);
        return;
      }
      const stop = (): void => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', stop);
        resolve(true);
      }, ms).unref();
      signal.addEventListener('abort', stop, { once: true });
    });
  }

  /**
   * End every call, stop the providers and release everything, in at most about 15 seconds. Call
   * it when your process ends: calls that go on cost money until the provider's own limit.
   */
  stop(): Promise<void> {
    this.stopping ??= this.stopNow();
    return this.stopping;
  }

  private async stopNow(): Promise<void> {
    const { core } = this.calls;
    const { state, timings, adapters } = core;
    this.isRunning = false;
    core.closing.abort();
    // A check of a reported call holds the lock of its session, which its end needs.
    await settledWithin(
      Promise.allSettled([...state.claims.values()].map(({ done }) => done)),
      1000,
    );
    // A start that is being saved is not in the store's list yet, and no more begin.
    await settledWithin(Promise.allSettled(this.admissions), STORE_WAIT_MS);
    try {
      await withTimeout(this.endAll(), timings.shutdownMs);
    } catch (error) {
      core.logFailure('shutdown.drain.failed', error);
    }
    let left: string[] = [];
    try {
      left = (await withTimeout(this.store.listActive(), STORE_WAIT_MS)).map(({ id }) => id);
    } catch (error) {
      core.logFailure('shutdown.drain.failed', error);
    }
    await core.hooks.close(timings.hooksDrainMs);
    if (left.length)
      logEvent(this.logger, 'error', 'shutdown.drain.incomplete', { session_ids: left });
    state.anamLookups.clear();
    for (const adapter of adapters.values()) if (adapter instanceof TavusAdapter) adapter.close();
    await Promise.all(
      [...this.brainClients].map(async (client) => {
        try {
          await withTimeout(Promise.resolve((client as Closable | null)?.close?.()), CLOSE_WAIT_MS);
        } catch (error) {
          core.logFailure('shutdown.brain_close.failed', error);
        }
      }),
    );
  }

  private async endAll(): Promise<void> {
    const { core, endings } = this.calls;
    await core.state.runs.cancelAll();
    // All at once: there is no time to wait for a provider that cannot be reached.
    await Promise.all(
      (await this.store.listActive()).map(async ({ id }) => {
        try {
          await core.hold(id, async () => {
            const session = await this.store.get(id);
            if (session) await endings.end(session, 'shutdown');
          });
        } catch (error) {
          core.logFailure('shutdown.session.failed', error, { session_id: id });
        }
      }),
    );
  }

  /** @internal Shorten waiting times in tests. */
  setTimings(timings: Partial<Timings>): void {
    Object.assign(this.calls.core.timings, timings);
  }
}

/** Longest waits of a shutdown for the store and for the clients of the models. */
const STORE_WAIT_MS = 1000;
const CLOSE_WAIT_MS = 1000;

function toMs(seconds: number | null | undefined): number | null {
  return seconds === null || seconds === undefined ? null : seconds * 1000;
}

/** A persona that shares nothing with the original. */
function copied(persona: Persona): Persona {
  const { metadata, ...settings } = persona;
  return { ...structuredClone(settings), metadata: detached(metadata) };
}

function checkedPersona(persona: Persona, check: CheckLevel): Persona {
  if (!['none', 'ids', 'strict'].includes(check))
    throw inputError('check', 'Check must be "none", "ids", or "strict".');
  if (!isPlainObject(persona))
    throw new PersonaConfigError('persona', 'Expected a validated Persona.');
  return persona;
}

function checkedPrefix(prefix: string): string {
  const trimmed = prefix.replace(/\/+$/, '');
  if (trimmed && !trimmed.startsWith('/')) throw new ConfigError('prefix must start with "/"');
  return trimmed;
}

function checkOptions(options: PersonaServerOptions): void {
  const {
    brainFirstTokenTimeoutSeconds: firstToken,
    brainIdleTimeoutSeconds: idle,
    preflightTimeoutSeconds: preflight = 8,
    brainKeepaliveSeconds: keepalive = 10,
    heartbeatTimeoutSeconds: heartbeat = 30,
    reconnectSeconds: reconnect = 60,
    maxConcurrentSessions: concurrent = 3,
    maxSwitchesPerSession: switches = 3,
    maxSessionsPerUser: perUser,
  } = options;
  const positive = 'positive and finite';
  if (typeof firstToken === 'number')
    checkNumber('brainFirstTokenTimeoutSeconds', firstToken, firstToken > 0, positive);
  if (typeof idle === 'number') checkNumber('brainIdleTimeoutSeconds', idle, idle > 0, positive);
  checkNumber('preflightTimeoutSeconds', preflight, preflight > 0, positive);
  checkNumber('brainKeepaliveSeconds', keepalive, keepalive > 0, positive);
  checkNumber('heartbeatTimeoutSeconds', heartbeat, heartbeat > 0, positive);
  checkNumber('reconnectSeconds', reconnect, reconnect >= 0, 'nonnegative and finite');
  checkNumber('maxConcurrentSessions', concurrent, concurrent >= 1, 'at least 1');
  checkNumber('maxSwitchesPerSession', switches, switches >= 1, 'at least 1');
  if (typeof perUser === 'number')
    checkNumber('maxSessionsPerUser', perUser, perUser >= 1, 'at least 1');
}
