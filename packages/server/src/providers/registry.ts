/** The built-in providers and what each one requires of a persona. */
import { ConfigError } from '../errors';
import { ANAM_LANGUAGES, TAVUS_LANGUAGES } from '../languages';
import {
  brainModeOf,
  cameraPreference,
  hasRuntimeSettings,
  languageCode,
  type Persona,
  type ProviderName,
} from '../persona';

/** The deployment settings a persona is checked against. */
export interface ReadinessSettings {
  anamLlmId: string | null;
  tavusPalId: string | null;
}

interface ProviderSpec {
  /** Environment variable with the API key. */
  readonly keyEnv: string;
  /** Throw when the persona cannot work with this provider at all. */
  readonly checkPolicy: (persona: Persona) => void;
  /** Throw when the persona cannot be started with these deployment settings. */
  readonly checkReadiness: (persona: Persona, settings: ReadinessSettings) => void;
}

function checkAnamPolicy(persona: Persona): void {
  const { anam } = persona.providers;
  if (!anam || anam.language || anam.personaId) return; // Anam does not get the persona's language
  const code = languageCode(persona);
  if (code && !ANAM_LANGUAGES.has(code))
    throw new ConfigError(
      `language "${code}" is not in Anam's documented list. Set providers.anam.language to ` +
        'a code Anam accepts, or remove anam from the provider order',
    );
}

function checkAnamReadiness(persona: Persona, settings: ReadinessSettings): void {
  const { anam } = persona.providers;
  if (!anam) return;
  if (brainModeOf(persona, 'anam') === 'provider') {
    if (!anam.personaId && !anam.llmId)
      throw new ConfigError('providers.anam.llm_id requires an Anam LLM ID or saved persona ID');
    if (!anam.personaId && !anam.promptOverride && !persona.prompt)
      throw new ConfigError('prompt is required for an Anam LLM');
    return;
  }
  const hosted = anam.personaId
    ? 'persona_id'
    : anam.llmId
      ? 'llm_id'
      : anam.promptOverride
        ? 'prompt_override'
        : null;
  if (hosted) throw new ConfigError(`providers.anam.${hosted} requires provider brain mode`);
  if (!settings.anamLlmId) throw new ConfigError('anam_llm_id missing; run ixylor-persona setup');
}

function checkTavusPolicy(persona: Persona): void {
  const { tavus } = persona.providers;
  const code = languageCode(persona);
  if (code && !TAVUS_LANGUAGES.has(code))
    throw new ConfigError(
      `language "${code}" is not supported by Tavus. Remove tavus from the provider order ` +
        'or choose another language',
    );
  // An explicit PAL's own perception layer is verified during pre-flight.
  if (
    cameraPreference(persona) !== 'off' &&
    (!tavus || (tavus.perception === 'off' && !tavus.palId))
  ) {
    const field = persona.input.camera === null ? 'input.camera_to_provider' : 'input.camera';
    throw new ConfigError(`${field} requires tavus.perception or an explicit tavus.pal_id`);
  }
}

function checkTavusReadiness(persona: Persona, settings: ReadinessSettings): void {
  const { tavus } = persona.providers;
  if (!tavus) return;
  if (brainModeOf(persona, 'tavus') === 'provider') {
    if (!tavus.palId || hasRuntimeSettings(tavus))
      throw new ConfigError(
        'providers.tavus.pal_id requires a hosted PAL with no runtime overrides',
      );
  } else if (!tavus.palId && !settings.tavusPalId)
    throw new ConfigError(
      'providers.tavus.pal_id missing; run ' +
        'ixylor-persona setup and set TAVUS_PAL_ID to the printed deployment PAL id',
    );
}

export const PROVIDERS: Readonly<Record<ProviderName, ProviderSpec>> = {
  anam: {
    keyEnv: 'ANAM_API_KEY',
    checkPolicy: checkAnamPolicy,
    checkReadiness: checkAnamReadiness,
  },
  tavus: {
    keyEnv: 'TAVUS_API_KEY',
    checkPolicy: checkTavusPolicy,
    checkReadiness: checkTavusReadiness,
  },
};

/** Every built-in provider, in the order used when nothing else is configured. */
export const SUPPORTED_PROVIDERS: readonly ProviderName[] = ['anam', 'tavus'];

export function isProviderName(value: unknown): value is ProviderName {
  return typeof value === 'string' && Object.hasOwn(PROVIDERS, value);
}
