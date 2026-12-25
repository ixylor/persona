import { Emitter } from '../events';
import { PersonaError } from '../errors';
import type { SessionGrant } from '../api';
import type { AdapterContext, AdapterEvents, ClientAdapter } from './types';

/** Scriptable adapter for tests and offline demos. */
export class FakeAdapter implements ClientAdapter {
  readonly events = new Emitter<AdapterEvents>();
  readonly calls: string[] = [];
  /** Media contexts observed by the fake. */
  readonly contexts: AdapterContext[] = [];
  private releaseStart?: () => void;
  private stopped = false;
  private replies = 0;
  constructor(
    private readonly script: {
      start?: 'success' | 'failure' | 'stall';
      error?: Error;
      cameraSupported?: boolean;
      autoplayBlocked?: boolean;
      /** Text of the scripted reply to each user message (default `Reply to: <text>`). */
      reply?: string;
      /** Echo each user message back as a final user transcript, as Tavus does. */
      echoUserMessage?: boolean;
      /** Behave like a provider that does not listen while its greeting plays (Tavus). */
      greetsBeforeListening?: boolean;
      /** Longest user message (UTF-8 bytes) accepted; longer ones fail `turn_too_long`. */
      maxUserMessageBytes?: number;
    } = {},
  ) {}
  /** True when the script echoes user messages back (as Tavus does). */
  get echoesUserMessages(): boolean {
    return this.script.echoUserMessage === true;
  }
  /** True when scripted to hold push to talk until its greeting ends (as Tavus does). */
  get greetsBeforeListening(): boolean {
    return this.script.greetsBeforeListening === true;
  }
  /** Refuse a message longer than the scripted limit, like a size-limited provider. */
  validateUserMessage(text: string): void {
    const limit = this.script.maxUserMessageBytes;
    if (limit !== undefined && new TextEncoder().encode(text).length > limit)
      throw new PersonaError('turn_too_long', 'The turn is too long for the fake provider');
  }
  /** Start according to the configured script. */
  async start(_credentials: SessionGrant['credentials'], context: AdapterContext): Promise<void> {
    this.calls.push('start');
    this.contexts.push(context);
    if (this.script.start === 'failure') throw this.script.error ?? new Error('Fake start failure');
    if (this.script.start === 'stall')
      return new Promise<void>((resolve) => {
        this.releaseStart = resolve;
      });
    if (this.script.autoplayBlocked) this.events.emit('autoplayBlocked', undefined);
    this.events.emit('videoFrame', undefined);
  }
  /** Stop this fake and release a stalled start. */
  stop(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.stopped = true;
    this.calls.push('stop');
    this.releaseStart?.();
    this.releaseStart = undefined;
    for (const context of this.contexts)
      context.micStream.getTracks().forEach((track) => {
        track.stop();
      });
    this.events.clear();
    return Promise.resolve();
  }
  /** Record the requested mute state. */
  setMicMuted(muted: boolean): void {
    this.calls.push(`mute:${muted}`);
  }
  /** Record the selected input mode. */
  setInputMode(mode: AdapterContext['inputMode']): void {
    this.calls.push(`mode:${mode}`);
  }
  /** Record the selected microphone. */
  setMicDevice(id: string): void {
    this.calls.push(`mic:${id}`);
  }
  /** Record camera forwarding and return configured support. */
  setCameraEnabled(enabled: boolean): { supported: boolean } {
    this.calls.push(`camera:${enabled}`);
    return { supported: this.script.cameraSupported ?? true };
  }
  /** Record the selected camera. */
  setCameraDevice(id: string): void {
    this.calls.push(`cameraDevice:${id}`);
  }
  /** Record an interruption. */
  interrupt(): void {
    this.calls.push('interrupt');
  }
  /** Record a user message, optionally echo it, and answer with one scripted reply. */
  sendUserMessage(text: string): void {
    this.calls.push(`user:${text}`);
    const n = ++this.replies;
    if (this.script.echoUserMessage)
      this.events.emit('transcript', {
        id: `fake:user:${n}`,
        role: 'user',
        text,
        final: true,
        interrupted: false,
        provider: 'anam',
      });
    this.events.emit('transcript', {
      id: `fake:reply:${n}`,
      role: 'assistant',
      text: this.script.reply ?? `Reply to: ${text}`,
      final: true,
      interrupted: false,
      provider: 'anam',
    });
  }
  /** Record words the application has the avatar say; script their speech with `emit`. */
  say(text: string): void {
    this.calls.push(`say:${text}`);
  }
  /** Emit a simulated provider event. */
  emit<K extends keyof AdapterEvents>(event: K, value: AdapterEvents[K]): void {
    this.events.emit(event, value);
  }
}
