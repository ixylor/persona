import type { SessionGrant } from '../api';
import type { TranscriptEvent } from '../transcript';
import type { ProviderName } from '../providers';
import { Emitter } from '../events';

/** A normalized provider failure. */
export interface FailureSignal {
  provider: ProviderName;
  kind: string;
  /** The adapter could not establish who broke the connection. */
  transport?: boolean;
  detail?: string;
}
/** A non-fatal provider warning (the session continues), e.g. a rejected config update. */
export interface ProviderWarning {
  provider: ProviderName;
  /** Provider-side detail, for diagnostics; never contains user speech. */
  detail?: string;
}
/** Events emitted by a provider adapter. */
export interface AdapterEvents {
  failure: FailureSignal;
  networkQuality: 'good' | 'weak';
  warning: ProviderWarning;
  transcript: TranscriptEvent;
  speaking: { role: 'user' | 'assistant'; speaking: boolean };
  /** What the provider last heard from the user was only noise: no transcript follows. */
  noise: undefined;
  videoFrame: undefined;
  providerSessionId: string;
  autoplayBlocked: undefined;
}
/** Media context passed to each provider attempt. */
export interface AdapterContext {
  videoEl: HTMLVideoElement;
  audioEl: HTMLAudioElement;
  micStream: MediaStream;
  inputMode: 'hands_free' | 'push_to_talk';
  /** Effective mute state (mic off, or push to talk not held) before the first audio is sent. */
  micMuted: boolean;
  cameraEnabled: boolean;
  cameraToProvider: boolean;
  devices: { mic?: string; camera?: string; speaker?: string };
  /** The grant's `client_config.ptt` (provider push-to-talk tuning), when the server sent it. */
  ptt?: SessionGrant['client_config']['ptt'];
}
/** Provider adapter contract, including explicit cleanup. */
export interface ClientAdapter {
  readonly events: Emitter<AdapterEvents>;
  /** Provider signal used as a proxy for the start of playback. */
  readonly speechOnsetSource?: 'anam_message_stream' | 'tavus_speech_event';
  /** Observe when this adapter starts or stops sending the local camera track. */
  onCameraSharing?(callback: (shared: boolean) => void): () => void;
  /**
   * True when the provider reports a sent user message back as a user transcript (Tavus);
   * only then is a matching transcript dropped as an echo. Default false.
   */
  readonly echoesUserMessages?: boolean;
  /**
   * True when the provider does not listen while its opening greeting plays (Tavus): on a
   * greeting attempt the session keeps push to talk unavailable until the greeting ends.
   */
  readonly greetsBeforeListening?: boolean;
  start(credentials: SessionGrant['credentials'], context: AdapterContext): Promise<void>;
  stop(): Promise<void>;
  setMicMuted(muted: boolean): Promise<void> | void;
  setInputMode(mode: AdapterContext['inputMode']): Promise<void> | void;
  setMicDevice(id: string): Promise<void> | void;
  setCameraEnabled(enabled: boolean): Promise<{ supported: boolean }> | { supported: boolean };
  setCameraDevice(id: string): Promise<void> | void;
  interrupt(): void;
  /**
   * Check, before anything is committed, that `text` fits the provider's user-message path
   * (e.g. Tavus app messages are limited in size). Throws a `PersonaError` (`turn_too_long`)
   * when it cannot be sent as one message. Optional: absent means every text fits.
   */
  validateUserMessage?(text: string): void;
  /**
   * Send one finished user turn as text through the provider's own user-message path, so
   * the provider calls the brain with it exactly as if the user had just said it.
   */
  sendUserMessage(text: string): Promise<void> | void;
  /**
   * Have the avatar speak exactly this text, without asking the LLM. Resolves once the provider
   * took it; throws when it did not. Optional: without it `session.say()` fails.
   */
  say?(text: string): Promise<void> | void;
}
/** Injectable adapter factory used for tests and custom providers. */
export type AdapterFactory = () => Promise<ClientAdapter> | ClientAdapter;
