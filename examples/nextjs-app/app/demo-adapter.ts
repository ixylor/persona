import {
  FakeAdapter,
  type AdapterContext,
  type SessionGrant,
  type TranscriptEvent,
} from '@ixylor/persona';

type Provider = 'anam' | 'tavus';
/** Options of one simulated user speech piece. */
export interface FakeSpeechOptions {
  /** Provider marked the piece final (default true). */
  final?: boolean;
  /** Reuse an id to replace an earlier partial piece. */
  id?: string;
}
declare global {
  interface Window {
    /** Fake mode only: make the active demo provider "hear" the user say `text`. */
    __psdkFakeSpeak?: (text: string, options?: FakeSpeechOptions) => void;
  }
}
export const activeFake: { current: DemoAdapter | null } = { current: null };
let turn = 0;
let heard = 0;

/** Browser-only fake avatar with a canvas video stream and scriptable failures. */
export class DemoAdapter extends FakeAdapter {
  private canvas: HTMLCanvasElement | null = null;
  private stream: MediaStream | null = null;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private speechTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelStart?: () => void;
  private demoStopped = false;
  private speechId = '';
  private provider: Provider;
  private inputMode: AdapterContext['inputMode'] = 'hands_free';
  /** SDK session id, from the fake credential (`fake-<session id>-<attempt key>`). */
  private sessionId = '';
  private readonly speak = (text: string, options: FakeSpeechOptions = {}): void => {
    this.hear(text, options);
  };
  constructor(provider: Provider) {
    super();
    this.provider = provider;
  }
  /** Like Tavus, the fake Tavus echoes a sent user message back as a user transcript. */
  override get echoesUserMessages(): boolean {
    return this.provider === 'tavus';
  }
  /**
   * Ask the SDK server's brain route for the answer, the way a real provider does, so the
   * push-to-talk gate applies: an uncommitted call answers with nothing.
   */
  private async respond(text: string): Promise<void> {
    const response = await fetch(
      `/persona-example/fake-provider/${encodeURIComponent(this.sessionId)}/respond`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      },
    );
    if (!response.ok) throw new Error(`Fake provider brain call failed: ${response.status}`);
    const body: unknown = await response.json();
    const reply =
      typeof body === 'object' && body !== null && 'text' in body && typeof body.text === 'string'
        ? body.text
        : '';
    if (reply) this.say(reply);
  }
  override async start(
    credentials: SessionGrant['credentials'],
    context: AdapterContext,
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 400);
      this.cancelStart = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.cancelStart = undefined;
    if (this.isStopped()) return;
    await super.start(credentials, context);
    if (this.isStopped()) return;
    const id =
      credentials.type === 'anam' ? credentials.session_token : credentials.conversation_id;
    this.sessionId = /^fake-(ps_[0-9a-f]{26})/.exec(id)?.[1] ?? '';
    activeFake.current = this;
    this.inputMode = context.inputMode;
    window.__psdkFakeSpeak = this.speak;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    this.canvas = canvas;
    let tick = 0;
    const draw = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const gradient = ctx.createLinearGradient(0, 0, 640, 480);
      gradient.addColorStop(0, this.provider === 'anam' ? '#4454a5' : '#7d3d84');
      gradient.addColorStop(1, '#141a32');
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 640, 480);
      ctx.fillStyle = '#c4a7ff';
      ctx.beginPath();
      ctx.arc(320, 230, 92 + Math.sin(tick / 8) * 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#1a1d3a';
      ctx.beginPath();
      ctx.arc(285, 211, 8, 0, Math.PI * 2);
      ctx.arc(355, 211, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(320, 245, 33, 0.15, Math.PI - 0.15);
      ctx.stroke();
      tick++;
      this.emit('videoFrame', undefined);
    };
    draw();
    this.frameTimer = setInterval(draw, 100);
    this.stream = canvas.captureStream(12);
    context.videoEl.srcObject = this.stream;
    void context.videoEl.play().catch(() => this.emit('autoplayBlocked', undefined));
    this.speechTimer = setTimeout(
      () =>
        this.say(
          this.provider === 'anam'
            ? 'Hello! I am your demo avatar. Try interrupting me while I speak.'
            : 'Hello again! We are now connected through Tavus. The transcript remains with us.',
        ),
      200,
    );
  }
  say(message: string): void {
    // One reply at a time: a new reply replaces any still being spoken.
    if (this.speechTimer) clearTimeout(this.speechTimer);
    const id = `demo-${++turn}`;
    this.speechId = id;
    let index = 0;
    const words = message.split(' ');
    this.emit('speaking', { role: 'assistant', speaking: true });
    const step = () => {
      index = Math.min(index + 1, words.length);
      const event: TranscriptEvent = {
        id,
        role: 'assistant',
        text: words.slice(0, index).join(' '),
        final: index === words.length,
        interrupted: false,
        provider: this.provider,
      };
      this.emit('transcript', event);
      if (index === words.length) {
        this.emit('speaking', { role: 'assistant', speaking: false });
        this.speechTimer = null;
      } else this.speechTimer = setTimeout(step, 220);
    };
    this.speechTimer = setTimeout(step, 220);
  }
  echo(message: string): void {
    this.emit('transcript', {
      id: `demo-${++turn}`,
      role: 'user',
      text: message,
      final: true,
      interrupted: false,
      provider: this.provider,
    });
    this.say(
      `You said: "${message}". I am echoing your message slowly so you can test interruption and watch the transcript update while I speak.`,
    );
  }
  override interrupt(): void {
    super.interrupt();
    if (this.speechTimer) clearTimeout(this.speechTimer);
    this.speechTimer = null;
    this.emit('transcript', {
      id: this.speechId,
      role: 'assistant',
      text: 'Speech interrupted',
      final: true,
      interrupted: true,
      provider: this.provider,
    });
    this.emit('speaking', { role: 'assistant', speaking: false });
  }
  override setInputMode(mode: AdapterContext['inputMode']): void {
    super.setInputMode(mode);
    this.inputMode = mode;
  }
  /**
   * Simulated provider speech-to-text. Like a provider's own end-of-turn detection, each final
   * piece goes to the brain. Hands free, the server answers it; push to talk, the server holds
   * it back, and the avatar answers once, to the committed `sendUserMessage`.
   */
  hear(text: string, { final = true, id }: FakeSpeechOptions = {}): void {
    this.emit('transcript', {
      id: id ?? `demo-heard-${++heard}`,
      role: 'user',
      text,
      final,
      interrupted: false,
      provider: this.provider,
    });
    // A provider sends each final piece to the LLM; the SDK server decides whether it is
    // answered (hands free) or held back until a push-to-talk commit.
    if (final) void this.respond(text).catch(() => this.fail());
  }
  /** One committed push-to-talk turn: echoed back like Tavus does, then answered once. */
  override sendUserMessage(text: string): void {
    this.calls.push(`user:${text}`);
    if (this.provider === 'tavus')
      this.emit('transcript', {
        id: `demo-heard-${++heard}`,
        role: 'user',
        text,
        final: true,
        interrupted: false,
        provider: this.provider,
      });
    void this.respond(text).catch(() => this.fail());
  }
  fail(): void {
    this.emit('failure', { provider: this.provider, kind: 'simulated_failure' });
  }
  private isStopped(): boolean {
    return this.demoStopped;
  }
  override async stop(): Promise<void> {
    this.demoStopped = true;
    this.cancelStart?.();
    if (this.frameTimer) clearInterval(this.frameTimer);
    if (this.speechTimer) clearTimeout(this.speechTimer);
    this.stream?.getTracks().forEach((track) => track.stop());
    this.canvas = null;
    this.stream = null;
    this.frameTimer = null;
    this.speechTimer = null;
    if (activeFake.current === this) activeFake.current = null;
    if (window.__psdkFakeSpeak === this.speak) delete window.__psdkFakeSpeak;
    await super.stop();
  }
}
