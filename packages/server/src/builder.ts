/** Build a persona in code, with the same rules as persona files. */
import { randomUUID } from 'node:crypto';
import { parsePersona } from './config';
import { PersonaConfigError } from './errors';
import {
  hasRuntimeSettings,
  type AnamConfig,
  type AnamDataRetention,
  type AnamDirectorNotes,
  type BrainMode,
  type CameraMode,
  type IdleConfig,
  type InputMode,
  type Persona,
  type ProviderName,
  type TavusConfig,
  type TavusTts,
  type VoiceDetection,
  type VoiceSource,
} from './persona';

/** Anam settings. Either `avatarId` with `voiceId`, or `personaId` of a persona saved at Anam. */
export type AnamSettings = Partial<
  Omit<AnamConfig, 'directorNotes' | 'voiceSource' | 'voiceDetection' | 'dataRetention'>
> & {
  /** How a Cara 4 avatar acts. */
  directorNotes?: Partial<AnamDirectorNotes> | null;
  /** The vendor voice this Anam voice was imported from. */
  voiceSource?: (Pick<VoiceSource, 'vendor' | 'voiceId'> & { model?: string | null }) | null;
  voiceDetection?: Partial<VoiceDetection> | null;
  dataRetention?: Partial<AnamDataRetention>;
};

/** Tavus voice settings. */
export type TavusVoice = Pick<TavusTts, 'engine' | 'externalVoiceId'> & Partial<TavusTts>;

/** Tavus settings. An explicit `palId` already defines voice, perception and turn-taking. */
export type TavusSettings = Pick<TavusConfig, 'faceId'> &
  Partial<Omit<TavusConfig, 'faceId' | 'tts'>> & { tts?: TavusVoice | null };

/** Idle detection times. */
export type IdleSettings = Partial<IdleConfig>;

export interface BuildPersonaOptions {
  /**
   * System prompt for your LLM, or for a temporary Anam persona. Never sent to a persona saved at
   * Anam (use `anam.promptOverride`) or to a hosted Tavus PAL. Built-in LLMs need one.
   */
  prompt?: string | null;
  /** `sdk` (your server answers) or `provider`. Default: the server's setting. */
  brain?: BrainMode | null;
  /** First words of the avatar. Default: none. */
  greeting?: string | null;
  /** Providers in the order they are tried. Default: the server's order. */
  providers?: readonly ProviderName[] | null;
  anam?: AnamSettings | null;
  tavus?: TavusSettings | null;
  /** Longest call, 30 to 3600 seconds. Default: 900. */
  maxSessionSeconds?: number;
  inputMode?: InputMode;
  /** Deprecated: `true` means `camera: 'optional'`. */
  cameraToProvider?: boolean;
  /** Give your brain what Tavus saw and heard in the current turn. */
  perceptionToBrain?: boolean;
  /** Lowercase letters, digits and hyphens. Default: a generated name. */
  name?: string | null;
  /** `required` needs every provider in the order to accept a camera; Anam does not. */
  camera?: CameraMode | null;
  /**
   * Language of the whole conversation, for example `es` or `pt-BR`. The LLM is told to speak it,
   * the greeting is translated by a built-in LLM and the provider listens for it.
   */
  language?: string | null;
  /** Replaces the text added to the prompt for `language`. `""` adds and translates nothing. */
  languageInstruction?: string | null;
  /**
   * Report a call nobody speaks in, and end it if the silence goes on. `true` means after 180
   * seconds, and 120 seconds more.
   */
  idle?: boolean | IdleSettings;
  /** Warn this many seconds before the time limit. */
  endingSoonSeconds?: number | null;
}

/**
 * Build a validated persona for one call, for example in your own start endpoint.
 *
 * Throws {@link PersonaConfigError} when a setting, or a combination of them, is invalid.
 */
export function buildPersona(options: BuildPersonaOptions = {}): Persona {
  const persona = parsePersona({
    name: options.name ?? `persona-${randomUUID().replaceAll('-', '')}`,
    prompt: options.prompt ?? '',
    brainMode: options.brain ?? null,
    greeting: options.greeting ?? null,
    language: options.language ?? null,
    languageInstruction: options.languageInstruction ?? null,
    maxSessionSeconds: options.maxSessionSeconds,
    endingSoonSeconds: options.endingSoonSeconds ?? null,
    idle: options.idle ?? false,
    failover: { order: options.providers ?? null },
    input: {
      mode: options.inputMode,
      camera: options.camera ?? null,
      cameraToProvider: options.cameraToProvider,
      perceptionToBrain: options.perceptionToBrain,
    },
    providers: { anam: options.anam ?? null, tavus: options.tavus ?? null },
  });
  const { tavus } = persona.providers;
  if (tavus?.palId && hasRuntimeSettings(tavus))
    throw new PersonaConfigError(
      'providers.tavus.pal_id',
      'An explicit PAL already defines its voice, perception and turn-taking. ' +
        'Remove pal_id or omit tts, perception and turn_taking_patience overrides.',
      'tavus',
    );
  return persona;
}
