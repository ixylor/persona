/** The built-in models, configured by environment variables. */
import type { Env } from '../config';
import { ConfigError } from '../errors';
import { AnthropicBrain, type AnthropicEffort } from './anthropic';
import { AzureOpenAIBrain } from './azure-openai';
import { GoogleBrain } from './google';
import type { LLMAdapter } from './types';

const AZURE = [
  'AZURE_OPENAI_ENDPOINT',
  'AZURE_OPENAI_DEPLOYMENT',
  'AZURE_OPENAI_API_VERSION',
  'AZURE_OPENAI_API_KEY',
] as const;
const VERTEX = ['GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'] as const;
const EFFORTS: readonly AnthropicEffort[] = ['low', 'medium', 'high', 'max'];

interface BuiltIn {
  /** The variables this model needs. */
  required: (env: Env) => readonly string[];
  create: (env: Env) => LLMAdapter;
}

function has(env: Env, name: string): boolean {
  return Boolean(env[name]?.trim());
}

function usesVertex(env: Env): boolean {
  if (env.GOOGLE_GENAI_USE_VERTEXAI?.toLowerCase() !== 'true') return false;
  return (
    VERTEX.every((name) => has(env, name)) ||
    !(has(env, 'GEMINI_API_KEY') || has(env, 'GOOGLE_API_KEY'))
  );
}

function googleKey(env: Env): string {
  return has(env, 'GOOGLE_API_KEY') ? 'GOOGLE_API_KEY' : 'GEMINI_API_KEY';
}

const BUILT_IN: ReadonlyMap<string, BuiltIn> = new Map<string, BuiltIn>([
  [
    'azure',
    {
      required: () => AZURE,
      create: (env) =>
        new AzureOpenAIBrain({
          endpoint: env[AZURE[0]] ?? '',
          deployment: env[AZURE[1]] ?? '',
          apiVersion: env[AZURE[2]] ?? '',
          apiKey: env[AZURE[3]] ?? '',
        }),
    },
  ],
  [
    'anthropic',
    {
      required: () => ['ANTHROPIC_API_KEY'],
      create: (env) => {
        const effort = EFFORTS.find((level) => level === env.PERSONA_ANTHROPIC_EFFORT);
        if (env.PERSONA_ANTHROPIC_EFFORT && !effort)
          throw new ConfigError('Invalid PERSONA_ANTHROPIC_EFFORT');
        return new AnthropicBrain({
          apiKey: env.ANTHROPIC_API_KEY ?? '',
          ...(env.PERSONA_ANTHROPIC_MODEL ? { model: env.PERSONA_ANTHROPIC_MODEL } : {}),
          ...(effort ? { effort } : {}),
        });
      },
    },
  ],
  [
    'google',
    {
      required: (env) => ['PERSONA_GOOGLE_MODEL', ...(usesVertex(env) ? VERTEX : [googleKey(env)])],
      create: (env) =>
        new GoogleBrain({
          model: env.PERSONA_GOOGLE_MODEL ?? '',
          ...(usesVertex(env)
            ? {
                vertexai: true,
                project: env.GOOGLE_CLOUD_PROJECT ?? '',
                location: env.GOOGLE_CLOUD_LOCATION ?? '',
              }
            : { apiKey: env[googleKey(env)] ?? '' }),
        }),
    },
  ],
]);

/** Names of the built-in models, in the order they are tried by default. */
export const BUILT_IN_BRAINS: readonly string[] = [...BUILT_IN.keys()];

function missingVariables(name: string, env: Env): string[] {
  return (BUILT_IN.get(name)?.required(env) ?? []).filter((variable) => !has(env, variable));
}

/** Throw when a built-in model of this order lacks an environment variable. */
export function checkBrainEnv(order: readonly string[], env: Env): void {
  for (const name of order) {
    const missing = missingVariables(name, env);
    if (missing.length)
      throw new ConfigError(`brain_order: ${name} requires ${missing.join(', ')}`);
  }
}

/** Throw unless this is an order of different built-in models that are all configured. */
export function checkBuiltInOrder(order: readonly unknown[], env: Env): void {
  const names = order.filter((name) => typeof name === 'string' && BUILT_IN.has(name)) as string[];
  if (order.length === 0 || names.length !== order.length)
    throw new ConfigError('PERSONA_BRAIN_ORDER must contain built-in brain names');
  if (new Set(names).size !== names.length)
    throw new ConfigError('PERSONA_BRAIN_ORDER must contain unique model names');
  checkBrainEnv(names, env);
}

/** Make one built-in model from the environment. */
export function createBuiltIn(name: string, env: Env): LLMAdapter {
  const builtIn = BUILT_IN.get(name);
  if (!builtIn) throw new ConfigError(`Unknown built-in model '${name}'`);
  return builtIn.create(env);
}

/** Make every built-in model whose environment variables are set. */
export function brainsFromEnv(env: Env = process.env): Record<string, LLMAdapter> {
  return Object.fromEntries(
    BUILT_IN_BRAINS.filter((name) => missingVariables(name, env).length === 0).map((name) => [
      name,
      createBuiltIn(name, env),
    ]),
  );
}
