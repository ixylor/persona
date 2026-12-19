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
  private speechId = '';
  private provider: Provider;
  private inputMode: AdapterContext['inputMode'] = 'hands_free';
  private readonly speak = (text: string, options: FakeSpeechOptions = {}): void => {
    this.hear(text, options);
  };
  constructor(provider: Provider) {
    super();
    this.provider = provider;
  }
  override async start(
    credentials: SessionGrant['credentials'],
    context: AdapterContext,
  ): Promise<void> {
    if (this.provider === 'tavus') await new Promise<void>((resolve) => setTimeout(resolve, 400));
    await super.start(credentials, context);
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
   * Simulated provider speech-to-text. Hands free: a final piece ends the user's turn and the
   * avatar answers, like a provider's own end-of-turn detection. Push to talk: pieces are only
   * transcribed; the avatar answers once, to the committed `sendUserMessage`.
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
    if (final && this.inputMode === 'hands_free') this.say(`You said: "${text}".`);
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
    this.say(`You said: "${text}". Thanks for holding to talk.`);
  }
  fail(): void {
    this.emit('failure', { provider: this.provider, kind: 'simulated_failure' });
  }
  override async stop(): Promise<void> {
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
