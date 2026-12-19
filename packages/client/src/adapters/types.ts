import type { SessionGrant } from '../api';
import type { TranscriptEvent } from '../transcript';
import { Emitter } from '../events';

/** A normalized provider failure. */
export interface FailureSignal {
  provider: 'anam' | 'tavus';
  kind: string;
  detail?: string;
}
/** Events emitted by a provider adapter. */
export interface AdapterEvents {
  failure: FailureSignal;
  transcript: TranscriptEvent;
  speaking: { role: 'user' | 'assistant'; speaking: boolean };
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
}
/** Provider adapter contract, including explicit cleanup. */
export interface ClientAdapter {
  readonly events: Emitter<AdapterEvents>;
  /**
   * True when the provider reports a sent user message back as a user transcript (Tavus);
   * only then is a matching transcript dropped as an echo. Default false.
   */
  readonly echoesUserMessages?: boolean;
  start(credentials: SessionGrant['credentials'], context: AdapterContext): Promise<void>;
  stop(): Promise<void>;
  setMicMuted(muted: boolean): Promise<void> | void;
  setInputMode(mode: AdapterContext['inputMode']): Promise<void> | void;
  setMicDevice(id: string): Promise<void> | void;
  setCameraEnabled(enabled: boolean): Promise<{ supported: boolean }> | { supported: boolean };
  setCameraDevice(id: string): Promise<void> | void;
  interrupt(): void;
  /**
   * Send one finished user turn as text through the provider's own user-message path, so
   * the provider calls the brain with it exactly as if the user had just said it.
   */
  sendUserMessage(text: string): Promise<void> | void;
}
/** Injectable adapter factory used for tests and custom providers. */
export type AdapterFactory = () => Promise<ClientAdapter> | ClientAdapter;
