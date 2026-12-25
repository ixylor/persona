/**
 * Try an application on your own computer without an avatar provider. Pair it with
 * `local_persona_server` from the Python package. Not for production.
 */
import { Emitter } from './events';
import type { SessionGrant } from './api';
import type {
  AdapterContext,
  AdapterEvents,
  AdapterFactory,
  ClientAdapter,
} from './adapters/types';
import type { ProviderName } from './providers';

/** Options of {@link localAdapters}. */
export interface LocalOptions {
  /** Where the server mounts the SDK router, as in `PersonaClient` (for example `/persona`). */
  baseUrl: string;
  fetch?: typeof fetch;
}

/** Shows a text box in place of the avatar; what you type is what the user "says". */
class LocalAdapter implements ClientAdapter {
  readonly events = new Emitter<AdapterEvents>();
  private readonly panel = document.createElement('form');
  private readonly input = document.createElement('input');
  private readonly hint = document.createElement('p');
  private context?: AdapterContext;
  private call = '';
  private mode: AdapterContext['inputMode'] = 'hands_free';
  private muted = true;
  private frames?: ReturnType<typeof setInterval>;
  private answer?: AbortController;
  private turns = 0;
  constructor(
    private readonly provider: ProviderName,
    private readonly options: LocalOptions,
  ) {}
  start(credentials: SessionGrant['credentials'], context: AdapterContext): Promise<void> {
    this.context = context;
    this.call =
      credentials.type === 'anam' ? credentials.session_token : credentials.conversation_id;
    this.input.setAttribute('aria-label', 'What you say');
    this.input.placeholder = 'Type what you say';
    this.panel.style.cssText =
      'display:grid;place-content:center;gap:8px;min-height:240px;height:100%;text-align:center;color:#fff';
    this.panel.append(this.hint, this.input);
    this.panel.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.mode === 'hands_free' && !this.muted) this.hear(true);
    });
    this.muted = context.micMuted;
    this.setInputMode(context.inputMode);
    context.videoEl.style.display = 'none';
    context.videoEl.after(this.panel);
    // The session treats a provider that sends no video as stalled.
    this.frames = setInterval(() => {
      this.events.emit('videoFrame', undefined);
    }, 1000);
    this.events.emit('videoFrame', undefined);
    return Promise.resolve();
  }
  stop(): Promise<void> {
    if (this.frames) clearInterval(this.frames);
    this.answer?.abort();
    this.panel.remove();
    if (this.context) {
      this.context.videoEl.style.display = '';
      this.context.micStream.getTracks().forEach((track) => {
        track.stop();
      });
    }
    this.events.clear();
    return Promise.resolve();
  }
  setInputMode(mode: AdapterContext['inputMode']): void {
    this.mode = mode;
    this.hint.textContent =
      mode === 'push_to_talk'
        ? 'Local mode, no avatar. Type, then hold to talk.'
        : 'Local mode, no avatar. Type, then press Enter.';
  }
  setMicMuted(muted: boolean): void {
    const opened = this.muted && !muted;
    this.muted = muted;
    if (opened && this.mode === 'push_to_talk') this.hear(false);
  }
  setMicDevice(): void {
    // There is no real microphone input in local mode.
  }
  setCameraEnabled(): { supported: boolean } {
    return { supported: false };
  }
  setCameraDevice(): void {
    // There is no camera in local mode.
  }
  interrupt(): void {
    this.answer?.abort();
  }
  sendUserMessage(text: string): void {
    void this.ask(text);
  }
  /** "Transcribe" the typed text, and answer it at once when the user is hands-free. */
  private hear(answer: boolean): void {
    const text = this.input.value.trim();
    if (!text) return;
    this.input.value = '';
    this.show(`user-${++this.turns}`, 'user', text, true);
    if (answer) void this.ask(text);
  }
  /** Say the words of the application, in one piece. */
  say(text: string): void {
    this.answer?.abort();
    this.events.emit('speaking', { role: 'assistant', speaking: true });
    this.show(`assistant-${++this.turns}`, 'assistant', text, true);
    this.events.emit('speaking', { role: 'assistant', speaking: false });
  }
  private show(
    id: string,
    role: 'user' | 'assistant',
    text: string,
    final: boolean,
    interrupted = false,
  ): void {
    this.events.emit('transcript', { id, role, text, final, interrupted, provider: this.provider });
  }
  /** Get the answer from the application's own brain, as a provider would. */
  private async ask(text: string): Promise<void> {
    this.answer?.abort();
    const abort = new AbortController();
    this.answer = abort;
    const id = `assistant-${++this.turns}`;
    let said = '';
    try {
      const request = this.options.fetch ?? fetch;
      const response = await request(`${this.options.baseUrl.replace(/\/$/, '')}/local/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ call: this.call, text }),
        signal: abort.signal,
      });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      for await (const piece of answerPieces(response.body)) {
        if (!said) this.events.emit('speaking', { role: 'assistant', speaking: true });
        said += piece;
        this.show(id, 'assistant', said, false);
      }
      if (said) this.show(id, 'assistant', said, true);
    } catch (cause) {
      if (said) this.show(id, 'assistant', said, true, true);
      if (!abort.signal.aborted)
        this.events.emit('failure', {
          provider: this.provider,
          kind: 'local_answer_failed',
          transport: true,
          detail: cause instanceof Error ? cause.message : undefined,
        });
    } finally {
      if (said) this.events.emit('speaking', { role: 'assistant', speaking: false });
    }
  }
}

/** Text pieces of an OpenAI-style event stream, the format the SDK's brain route answers in. */
async function* answerPieces(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data: {')) continue;
      const chunk = JSON.parse(line.slice(6)) as {
        choices?: { delta?: { content?: string } }[];
      };
      const piece = chunk.choices?.[0]?.delta?.content;
      if (piece) yield piece;
    }
  }
}

/**
 * Adapters for `PersonaClient({ adapterFactories })` or `PersonaProvider` that run calls against
 * a server made with `local_persona_server`: no provider, no avatar, no cost.
 */
export function localAdapters(options: LocalOptions): Record<ProviderName, AdapterFactory> {
  return {
    anam: () => new LocalAdapter('anam', options),
    tavus: () => new LocalAdapter('tavus', options),
  };
}
