/** Reading and checking personas, and the server's environment settings. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ConfigError, PersonaConfigError } from './errors';
import { normalizeLanguage } from './languages';
import {
  acceptsCamera,
  cameraPreference,
  hasRuntimeSettings,
  MAX_SESSION_SECONDS,
  type AnamConfig,
  type AnamDirectorNotes,
  type BrainMode,
  type CameraMode,
  type Failover,
  type IdleConfig,
  type InputConfig,
  type Persona,
  type PersonaBrain,
  type ProviderName,
  type Providers,
  type TavusConfig,
  type VoiceDetection,
  type VoiceSource,
} from './persona';
import { isProviderName, PROVIDERS, SUPPORTED_PROVIDERS } from './providers/registry';
import {
  before,
  decimal,
  flag,
  integer,
  list,
  mapping,
  nullable,
  object,
  oneOf,
  optional,
  required,
  text,
  ValidationIssue,
  withDefault,
  type Parser,
} from './validate';

/** Providers known only through adapters the application passed to the server. */
type Injected = ReadonlySet<string>;

const brainMode = oneOf<BrainMode>('sdk', 'provider');
const identifier = text({ min: 1, max: 128 });
/** YAML reads an unquoted `off` as `false`. */
const yamlOff = <T>(parser: Parser<T>): Parser<T> =>
  before((value) => (value === false ? 'off' : value), parser);

function providerOrder(injected: Injected): Parser<ProviderName[] | null> {
  const builtIn = nullable(list(oneOf<ProviderName>(...SUPPORTED_PROVIDERS)));
  return (value, path) => {
    // A resolved order may name providers that exist only as injected adapters.
    if (
      injected.size > 0 &&
      Array.isArray(value) &&
      value.every((name) => isProviderName(name) || injected.has(name as string))
    )
      return [...(value as ProviderName[])];
    return builtIn(value, path);
  };
}

const failover = (injected: Injected): Parser<Failover> =>
  object('Failover', {
    order: withDefault(providerOrder(injected), null),
    startTimeoutMs: withDefault(integer({ min: 1000, max: 120_000 }), 15_000),
    mediaStallMs: withDefault(integer({ min: 1000, max: 60_000 }), 8000),
    returnToPrimary: withDefault((value, path): false => {
      if (value !== false) throw new ValidationIssue(path, 'Input should be False');
      return false;
    }, false),
  });

const input: Parser<InputConfig> = object('InputConfig', {
  mode: withDefault(oneOf('hands_free', 'push_to_talk'), 'hands_free'),
  camera: withDefault(yamlOff(nullable(oneOf<CameraMode>('off', 'optional', 'required'))), null),
  cameraToProvider: withDefault(flag, false),
  perceptionToBrain: withDefault(flag, false),
});

const personaBrain: Parser<PersonaBrain> = object('Brain', {
  order: optional<string[]>((value, path) => {
    const names = list(text(), { min: 1, max: 5 })(value, path);
    if (new Set(names).size !== names.length || !names.every((n) => /^[a-z0-9_-]{1,64}$/.test(n)))
      throw new ValidationIssue(
        path,
        'brain.order requires unique names matching [a-z0-9_-]{1,64}',
      );
    return names;
  }),
  exhaustedLine: optional(text()),
});

const idleTimes: Parser<IdleConfig> = object(
  'IdleConfig',
  {
    afterSeconds: withDefault(decimal({ min: 10, max: MAX_SESSION_SECONDS }), 180),
    endAfterSeconds: withDefault(nullable(decimal({ min: 10, max: MAX_SESSION_SECONDS })), 120),
  },
  { closed: true },
);

const voiceSource: Parser<VoiceSource> = object('VoiceSource', {
  vendor: required(oneOf<VoiceSource['vendor']>('elevenlabs', 'cartesia', 'fish'), ['provider']),
  voiceId: required(identifier),
  model: optional(text()),
});

const voiceDetection: Parser<VoiceDetection> = object('VoiceDetection', {
  endOfSpeechSensitivity: optional(decimal({ min: 0, max: 1 })),
  silenceBeforeAutoEndTurnSeconds: optional(decimal({ min: 0.5, max: 10 })),
  silenceBeforeSessionEndSeconds: optional(decimal({ min: 30, max: 7200 })),
  silenceBeforeSkipTurnSeconds: optional(decimal({ min: 0, max: 900 })),
});

const directorNoteFields = object(
  'AnamDirectorNotes',
  {
    presetStyle: optional(
      oneOf<NonNullable<AnamDirectorNotes['presetStyle']>>(
        'neutral',
        'happy',
        'warm',
        'playful',
        'supportive',
        'sad',
        'angry',
        'distressed',
      ),
    ),
    customStylePrompt: optional(text({ min: 1, max: 2000 })),
    customIdlingStylePrompt: optional(text({ min: 1, max: 2000 })),
    expressivity: optional(decimal({ min: 0, max: 1 })),
  },
  { closed: true },
);

const directorNotes: Parser<AnamDirectorNotes> = (value, path) => {
  const notes = directorNoteFields(value, path);
  if (notes.presetStyle && (notes.customStylePrompt || notes.customIdlingStylePrompt))
    throw new ValidationIssue(path, 'Use either preset_style or your own style prompts, not both');
  return notes;
};

const dataRetention = object('AnamDataRetention', {
  recording: withDefault(flag, false),
  transcripts: withDefault(flag, true),
});

const anamFields = object('AnamConfig', {
  avatarId: optional(identifier),
  voiceId: optional(identifier),
  llmId: optional(identifier),
  personaId: optional(identifier),
  brain: optional(brainMode),
  promptOverride: optional(text({ min: 1 })),
  avatarModel: optional(text()),
  directorNotes: optional(directorNotes),
  language: optional(text({ min: 1 })),
  voiceSource: optional(voiceSource),
  voiceDetection: optional(voiceDetection),
  dataRetention: withDefault(dataRetention, { recording: false, transcripts: true }),
});

const anamConfig: Parser<AnamConfig> = (value, path) => {
  const anam = anamFields(value, path);
  const refuse = (message: string): never => {
    throw new ValidationIssue(path, message);
  };
  if (anam.personaId) {
    if (anam.llmId) refuse('providers.anam.persona_id cannot be combined with llm_id');
  } else if (!anam.avatarId || !anam.voiceId)
    refuse(
      `providers.anam.${anam.avatarId ? 'voice_id' : 'avatar_id'} is required without a saved persona`,
    );
  if (anam.directorNotes && anam.personaId)
    refuse('director_notes cannot be combined with persona_id: Anam ignores them there');
  if (anam.directorNotes && anam.avatarModel?.startsWith('cara-3'))
    refuse('director_notes need a Cara 4 avatar_model: cara-3 ignores them');
  return anam;
};

const tavusConfig: Parser<TavusConfig> = object('TavusConfig', {
  faceId: required(identifier),
  palId: optional(identifier),
  tts: optional(
    object('TavusTTS', {
      engine: required(oneOf('cartesia', 'elevenlabs')),
      externalVoiceId: required(identifier),
      model: optional(text()),
      apiKeyEnv: optional(text({ pattern: /^[A-Z_][A-Z0-9_]*$/ })),
    }),
  ),
  perception: withDefault(yamlOff(oneOf('off', 'raven-1', 'raven-2')), 'off'),
  turnTakingPatience: withDefault(oneOf('low', 'medium', 'high'), 'medium'),
  brain: optional(brainMode),
});

const providers: Parser<Providers> = object('Providers', {
  anam: optional(anamConfig),
  tavus: optional(tavusConfig),
});

const language: Parser<string | null> = (value, path) => {
  // YAML reads an unquoted `no` as `false`.
  const given = nullable(text())(value === false ? 'no' : value, path);
  if (given === null) return null;
  try {
    return normalizeLanguage(given);
  } catch (error) {
    throw new ValidationIssue(path, (error as Error).message);
  }
};

const personaFields = (injected: Injected): Parser<Persona> =>
  object('Persona', {
    name: required(text({ pattern: /^[a-z0-9-]+$/ })),
    prompt: withDefault(text(), ''),
    greeting: optional(text()),
    language: withDefault(language, null),
    languageInstruction: optional(text()),
    failover: required(failover(injected)),
    brain: withDefault(personaBrain, { order: null, exhaustedLine: null }),
    brainMode: optional(brainMode),
    input: withDefault(input, {
      mode: 'hands_free',
      camera: null,
      cameraToProvider: false,
      perceptionToBrain: false,
    }),
    providers: required(providers),
    maxSessionSeconds: withDefault(integer({ min: 30, max: MAX_SESSION_SECONDS }), 900),
    endingSoonSeconds: optional(integer({ min: 1, max: MAX_SESSION_SECONDS })),
    idle: withDefault(
      before(
        (value) => (value === true ? {} : value === false ? null : value),
        nullable(idleTimes),
      ),
      null,
    ),
    metadata: withDefault(mapping, {}),
  });

function checkOrder(persona: Persona, order: readonly ProviderName[]): void {
  if (order.length < 1 || order.length > 3 || new Set(order).size !== order.length)
    throw new ConfigError('failover.order must contain 1..3 unique providers');
  const builtIn = order.filter(isProviderName);
  for (const name of builtIn)
    if (persona.providers[name] === null)
      throw new ConfigError(`providers.${name} required by failover.order`);
  for (const name of builtIn) PROVIDERS[name].checkPolicy(persona);
  if (cameraPreference(persona) === 'required' && !order.every(acceptsCamera))
    throw new ConfigError(
      'camera: required needs every provider in failover.order to accept the camera ' +
        '(Anam does not); use optional or a Tavus-only order',
    );
}

/** The first word of a message names the field it is about. */
export function fieldOf(message: string): string {
  return (message.split(/\s/, 1)[0] ?? '').replace(/:+$/, '');
}

const NONE_INJECTED: Injected = new Set();

/**
 * Validate a persona from a file, a database or your own code. Names may be `snake_case`, as in
 * persona files, or `camelCase`. Throws {@link PersonaConfigError}.
 */
export function parsePersona(value: unknown, injected: Injected = NONE_INJECTED): Persona {
  try {
    const persona = personaFields(injected)(value, []);
    if (persona.input.camera === 'off' && persona.input.cameraToProvider)
      throw new ConfigError('input.camera: off conflicts with camera_to_provider');
    const { order } = persona.failover;
    if (order !== null) checkOrder(persona, order);
    else if (SUPPORTED_PROVIDERS.every((name) => persona.providers[name] === null))
      throw new ConfigError('providers: configure at least one provider');
    return persona;
  } catch (error) {
    if (error instanceof ConfigError)
      throw new PersonaConfigError(fieldOf(error.message), error.message);
    if (error instanceof ValidationIssue)
      throw new PersonaConfigError(error.path.join('.') || fieldOf(error.message), error.message);
    throw error;
  }
}

/** A persona problem as one line that names the field. */
function described(error: PersonaConfigError): string {
  return error.field && !error.message.startsWith(error.field)
    ? `${error.field}: ${error.message}`
    : error.message;
}

/** Tell the developer about settings that work, but maybe not as expected. */
export type Warn = (message: string) => void;

const processWarning: Warn = (message) => {
  process.emitWarning(message, 'PersonaWarning');
};

export interface LoadOptions {
  /** Providers that have an API key. Personas may then use only these. */
  available?: ReadonlySet<string>;
  /** Order for personas without one. Default: Anam, then Tavus. */
  providerOrder?: readonly string[];
  /** Receives warnings, for example about voices that differ. Default: a process warning. */
  onWarning?: Warn;
}

/** Where personas come from: a file or folder, or a list of personas and plain objects. */
export type PersonaSource = string | readonly (Persona | Record<string, unknown>)[];

/**
 * Load personas from a JSON or YAML file, a folder of them, or a list.
 *
 * A persona without `failover.order` gets `providerOrder`, limited to the providers it has
 * settings for and, when `available` is given, to those.
 */
export function loadPersonas(source: PersonaSource, options: LoadOptions = {}): Persona[] {
  const available = options.available ?? null;
  const order = validateProviderOrder(options.providerOrder ?? null, available);
  return readPersonas(source, (persona) =>
    resolveOrder(persona, order, available, options.onWarning ?? processWarning),
  );
}

/** Check a configured provider order, or return the default one for the available providers. */
export function validateProviderOrder(
  order: unknown,
  available: ReadonlySet<string> | null,
): ProviderName[] {
  if (order === null || order === undefined)
    return SUPPORTED_PROVIDERS.filter((name) => available === null || available.has(name));
  if (!Array.isArray(order))
    throw new ConfigError('provider_order: expected 1..3 unique providers in a sequence');
  const names: unknown[] = order;
  if (!names.every((name) => typeof name === 'string'))
    throw new ConfigError('provider_order: entries must be strings');
  if (names.length < 1 || names.length > 3 || new Set(names).size !== names.length)
    throw new ConfigError('provider_order: expected 1..3 unique providers');
  return names.map((name) => {
    if (!isProviderName(name)) throw new ConfigError(`provider_order: unknown provider '${name}'`);
    if (available !== null && !available.has(name))
      throw new ConfigError(
        `provider_order: ${name} is not configured (set ${PROVIDERS[name].keyEnv})`,
      );
    return name;
  });
}

const FILE_TYPES = new Set(['.json', '.yaml', '.yml']);

/** Read personas and pass each through `resolve`; errors name the file or list entry. */
export function readPersonas(
  source: PersonaSource,
  resolve: (persona: Persona) => Persona,
  injected: Injected = NONE_INJECTED,
  onIgnoredPalSettings: () => void = () => undefined,
): Persona[] {
  const fromFiles = typeof source === 'string';
  const entries: Entry[] = fromFiles
    ? personaFiles(source).flatMap(readPersonaFile)
    : source.map((value, index) => ({ value, location: `personas[${index}]` }));
  const personas = new Map<string, Persona>();
  for (const { value, location } of entries) {
    try {
      const parsed = parsePersona(value, injected);
      if (personas.has(parsed.name))
        throw new ConfigError(`name: duplicate persona ${parsed.name}`);
      const persona = resolve(parsed);
      const { tavus } = persona.providers;
      if (fromFiles && tavus?.palId && hasRuntimeSettings(tavus)) onIgnoredPalSettings();
      personas.set(persona.name, persona);
    } catch (error) {
      if (error instanceof PersonaConfigError)
        throw new ConfigError(`${location}: ${described(error)}`, { cause: error });
      if (error instanceof ConfigError)
        throw new ConfigError(`${location}: ${error.message}`, { cause: error });
      throw error;
    }
  }
  return [...personas.values()];
}

interface Entry {
  value: unknown;
  location: string;
}

function personaFiles(source: string): string[] {
  if (!statSync(source).isDirectory()) return [source];
  return readdirSync(source, { withFileTypes: true })
    .map((entry) => join(source, entry.name))
    .filter((path) => FILE_TYPES.has(extname(path)) && statSync(path).isFile())
    .sort();
}

function readPersonaFile(file: string): Entry[] {
  const type = extname(file);
  if (!FILE_TYPES.has(type))
    throw new ConfigError(`${file}: unsupported persona file suffix '${type}'`);
  const content = readFileSync(file, 'utf8');
  let data: unknown;
  try {
    data = type === '.json' ? JSON.parse(content) : readYaml(content);
  } catch (error) {
    throw new ConfigError(`${file}: ${(error as Error).message}`, { cause: error });
  }
  if (Array.isArray(data))
    return data.map((value: unknown, index) => ({ value, location: `${file}[${index}]` }));
  return [{ value: data, location: file }];
}

/** Read YAML 1.1, as the Python server does: `off` is false, and the last duplicate key wins. */
function readYaml(content: string): unknown {
  return parseYaml(content, {
    version: '1.1',
    uniqueKeys: false,
    logLevel: 'error',
    customTags: (tags) =>
      tags.map((tag) => {
        if (typeof tag === 'string' || tag.collection || !tag.test) return tag;
        if (tag.tag !== 'tag:yaml.org,2002:bool') return tag;
        // A single letter is text there, not a boolean.
        return { ...tag, test: new RegExp(`(?=..)${tag.test.source}`) };
      }),
  });
}

/** Give a persona its provider order and check it against the configured providers. */
export function resolveOrder(
  persona: Persona,
  defaultOrder: readonly ProviderName[],
  available: ReadonlySet<string> | null,
  warn: Warn,
): Persona {
  let order = persona.failover.order;
  let resolved = persona;
  if (order === null) {
    order = defaultOrder.filter((name) => persona.providers[name] !== null);
    if (order.length === 0)
      throw new ConfigError(
        `failover.order: none of the server's providers (${defaultOrder.join(', ')}) ` +
          'is configured in this persona',
      );
    resolved = { ...persona, failover: { ...persona.failover, order } };
    checkOrder(resolved, order);
  }
  for (const name of order)
    if (available !== null && !available.has(name))
      throw new ConfigError(`failover.order: missing server key for ${name}`);
  // Without a declared source voice nothing can be compared; `setup` reports that case.
  if (resolved.providers.anam?.voiceSource)
    for (const issue of voiceParityIssues(resolved)) warn(issue.message);
  if (resolved.language && order.includes('anam') && resolved.providers.anam?.personaId)
    // Both live at Anam, where the SDK can replace a prompt but not add to it.
    warn(
      "language does not change a saved Anam persona's own prompt or speech recognition: " +
        'set them in Anam Lab',
    );
  return resolved;
}

export interface ParityIssue {
  level: 'error' | 'warning';
  message: string;
}

/**
 * Say whether the Anam and Tavus voices of a persona can be the same voice.
 *
 * Only checked when both providers are in the order. ElevenLabs and Cartesia voices can be shared;
 * Fish Audio voices exist only at Anam, so that is an error.
 */
export function voiceParityIssues(persona: Persona): ParityIssue[] {
  const { anam, tavus } = persona.providers;
  const { order } = persona.failover;
  if (!order?.includes('anam') || !order.includes('tavus') || !anam || !tavus) return [];
  const warning = (message: string): ParityIssue[] => [{ level: 'warning', message }];
  const source = anam.voiceSource;
  if (!source) return warning('voice parity unverified: set providers.anam.voice_source');
  if (source.vendor === 'fish')
    return [
      {
        level: 'error',
        message:
          'voice parity impossible: Fish voices are Anam-only; Tavus supports cartesia or elevenlabs',
      },
    ];
  const { tts } = tavus;
  if (!tts) return warning('voice parity unverified: set providers.tavus.tts');
  if (source.vendor !== tts.engine || source.voiceId !== tts.externalVoiceId)
    return warning('voice will change on failover');
  if (source.model && tts.model && source.model !== tts.model)
    return warning('voice model will change on failover');
  return [];
}

/** Environment variables by name. */
export type Env = Readonly<Record<string, string | undefined>>;

/** Server settings from the environment; `null` when unset. */
export function envSettings(env: Env): {
  publicBaseUrl: string | null;
  anamApiKey: string | null;
  tavusApiKey: string | null;
  providerOrder: string | null;
  brainSecret: string | null;
  brainMode: string | null;
  tavusCallbackSecret: string | null;
  anamLlmId: string | null;
  tavusPalId: string | null;
  anamApiKeyId: string | null;
} {
  const read = (name: string): string | null => env[name] ?? null;
  return {
    publicBaseUrl: read('PERSONA_PUBLIC_BASE_URL'),
    anamApiKey: read(PROVIDERS.anam.keyEnv),
    tavusApiKey: read(PROVIDERS.tavus.keyEnv),
    providerOrder: read('PERSONA_PROVIDER_ORDER'),
    brainSecret: read('PERSONA_BRAIN_SECRET'),
    brainMode: read('PERSONA_BRAIN_MODE'),
    tavusCallbackSecret: read('PERSONA_TAVUS_CALLBACK_SECRET'),
    anamLlmId: read('ANAM_LLM_ID'),
    tavusPalId: read('TAVUS_PAL_ID'),
    anamApiKeyId: read('ANAM_API_KEY_ID'),
  };
}

/** Split `PERSONA_PROVIDER_ORDER`; spaces around names are ignored, empty names are refused. */
export function parseProviderOrder(value: string): string[] {
  const order = value.split(',').map((entry) => entry.trim());
  if (order.includes(''))
    throw new ConfigError('provider_order: empty entry in PERSONA_PROVIDER_ORDER');
  return order;
}
