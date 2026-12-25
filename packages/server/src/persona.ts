/** What a persona is. Files and the wire use the same names in `snake_case`. */
import { baseLanguage, languageLabel } from './languages';

/** An avatar provider with a built-in adapter. */
export type ProviderName = 'anam' | 'tavus';
/** Who writes the replies: this server (`sdk`) or an LLM hosted by the provider. */
export type BrainMode = 'sdk' | 'provider';
/** Whether a call may, or must, use the user's camera. */
export type CameraMode = 'off' | 'optional' | 'required';
/** How the user talks. */
export type InputMode = 'hands_free' | 'push_to_talk';

/** Provider order and the times after which the browser gives up on a provider. */
export interface Failover {
  /** Explicit provider order, or `null` to use the server's. */
  order: ProviderName[] | null;
  startTimeoutMs: number;
  mediaStallMs: number;
  returnToPrimary: false;
}

/** Initial media settings. */
export interface InputConfig {
  mode: InputMode;
  /**
   * `optional`: only providers that accept a camera get video. `required`: every provider in the
   * order must accept it. `null` derives it from `cameraToProvider`.
   */
  camera: CameraMode | null;
  /** Older form of `camera`: `true` means `optional`. */
  cameraToProvider: boolean;
  /** Give the brain what Tavus saw and heard in the current turn. */
  perceptionToBrain: boolean;
}

/** Overrides for the built-in LLM chain. */
export interface PersonaBrain {
  order: string[] | null;
  exhaustedLine: string | null;
}

/** When a call nobody speaks in is reported as idle, and when it is ended. */
export interface IdleConfig {
  /** Silence before the application hears `idle`. */
  afterSeconds: number;
  /** Further silence before the call is ended. `null` never ends it. */
  endAfterSeconds: number | null;
}

/** Vendor voice an Anam voice was imported from, to compare voices for failover. */
export interface VoiceSource {
  vendor: 'elevenlabs' | 'cartesia' | 'fish';
  voiceId: string;
  model: string | null;
}

/** Anam voice detection overrides. */
export interface VoiceDetection {
  endOfSpeechSensitivity: number | null;
  silenceBeforeAutoEndTurnSeconds: number | null;
  silenceBeforeSessionEndSeconds: number | null;
  /** Hands-free only: silence before Anam prompts the user. Push to talk always sends 0. */
  silenceBeforeSkipTurnSeconds: number | null;
}

/** What Anam keeps after a call. */
export interface AnamDataRetention {
  recording: boolean;
  /** Kept by default, because the server reads Anam's transcript after each stop. */
  transcripts: boolean;
}

/** How a Cara 4 avatar acts: a ready-made style, or your own description of one. */
export interface AnamDirectorNotes {
  presetStyle:
    'neutral' | 'happy' | 'warm' | 'playful' | 'supportive' | 'sad' | 'angry' | 'distressed' | null;
  customStylePrompt: string | null;
  /** How the avatar acts while it is not speaking. */
  customIdlingStylePrompt: string | null;
  /** 0 is subtle, 1 strongest. `null` uses Anam's default for the style. */
  expressivity: number | null;
}

/** Anam settings of a persona. */
export interface AnamConfig {
  avatarId: string | null;
  voiceId: string | null;
  llmId: string | null;
  personaId: string | null;
  brain: BrainMode | null;
  /**
   * Provider mode only: system prompt for Anam in place of a saved persona's own prompt. Without
   * it a saved Anam persona keeps its own and never receives the persona prompt.
   */
  promptOverride: string | null;
  avatarModel: string | null;
  /** Needs a Cara 4 avatar model. */
  directorNotes: AnamDirectorNotes | null;
  /** Speech recognition language for Anam only, in place of the persona's `language`. */
  language: string | null;
  voiceSource: VoiceSource | null;
  voiceDetection: VoiceDetection | null;
  dataRetention: AnamDataRetention;
}

/** Tavus voice settings. */
export interface TavusTts {
  engine: 'cartesia' | 'elevenlabs';
  externalVoiceId: string;
  model: string | null;
  /**
   * Name of a server environment variable with the vendor key of a private voice. Read when the
   * SDK registers a PAL; never logged or sent to the browser.
   */
  apiKeyEnv: string | null;
}

/** Tavus settings of a persona. */
export interface TavusConfig {
  faceId: string;
  palId: string | null;
  tts: TavusTts | null;
  perception: 'off' | 'raven-1' | 'raven-2';
  turnTakingPatience: 'low' | 'medium' | 'high';
  brain: BrainMode | null;
}

/** Settings per provider. */
export interface Providers {
  anam: AnamConfig | null;
  tavus: TavusConfig | null;
}

/** A validated conversation persona. Create one with `buildPersona` or `loadPersonas`. */
export interface Persona {
  name: string;
  prompt: string;
  greeting: string | null;
  /**
   * Language of the whole conversation, for example `es` or `pt-BR`: what the LLM is told to
   * speak, what the greeting is translated into and what the provider listens for.
   */
  language: string | null;
  /**
   * Text added to the prompt in place of the SDK's own instruction to speak `language`.
   * `""` adds nothing and speaks the greeting exactly as written.
   */
  languageInstruction: string | null;
  failover: Failover;
  brain: PersonaBrain;
  brainMode: BrainMode | null;
  input: InputConfig;
  providers: Providers;
  maxSessionSeconds: number;
  /** Warn this many seconds before the time limit. */
  endingSoonSeconds: number | null;
  /** Idle detection; `null` is off. */
  idle: IdleConfig | null;
  metadata: Record<string, unknown>;
}

/** Longest call any persona may have. */
export const MAX_SESSION_SECONDS = 3600;

/** Providers that can receive the user's camera. */
const CAMERA_PROVIDERS: ReadonlySet<string> = new Set<ProviderName>(['tavus']);

export function acceptsCamera(provider: string): boolean {
  return CAMERA_PROVIDERS.has(provider);
}

/** True when Tavus needs a PAL made for these settings. */
export function hasRuntimeSettings(tavus: TavusConfig): boolean {
  return tavus.tts !== null || tavus.perception !== 'off' || tavus.turnTakingPatience !== 'medium';
}

/** The language as providers accept it, without region. */
export function languageCode(persona: Persona): string | null {
  return persona.language === null ? null : baseLanguage(persona.language);
}

/** Add the instruction to speak the persona's language to a prompt. */
export function withLanguage(persona: Persona, prompt: string): string {
  if (persona.language === null) return prompt;
  const name = languageLabel(persona.language);
  const instruction =
    persona.languageInstruction ??
    `Always speak ${name}. Every reply must be in ${name} for the whole conversation, ` +
      'even if these instructions, earlier messages or the user use another language.';
  return [prompt, instruction].filter(Boolean).join('\n\n');
}

/** Who writes the replies while a provider is on the call. */
export function brainModeOf(persona: Persona, provider: ProviderName): BrainMode {
  return persona.providers[provider]?.brain ?? persona.brainMode ?? 'sdk';
}

/** True when this server writes the replies on at least one provider of the order. */
export function usesSdkBrain(persona: Persona): boolean {
  return (persona.failover.order ?? []).some((name) => brainModeOf(persona, name) === 'sdk');
}

/** The persona's camera preference, also from the older `cameraToProvider`. */
export function cameraPreference(persona: Persona): CameraMode {
  return persona.input.camera ?? (persona.input.cameraToProvider ? 'optional' : 'off');
}

/** The camera requirement for these providers: `off` when none of them accepts one. */
export function cameraFor(persona: Persona, order: readonly string[]): CameraMode {
  return order.some(acceptsCamera) ? cameraPreference(persona) : 'off';
}

/** The provider order of a persona the server has prepared. */
export function resolvedOrder(persona: Persona): ProviderName[] {
  const { order } = persona.failover;
  if (order === null) throw new Error('The provider order of this persona is not resolved yet');
  return order;
}
