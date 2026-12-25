// @vitest-environment jsdom
/** Local mode in the browser: typed words go through the SDK's normal turn handling. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdapterEvents, ClientAdapter } from '../src/adapters/types';
import { localAdapters } from '../src/local';
import { conformanceContext } from './conformance/adapter.conformance';

const encoder = new TextEncoder();
const piece = (content: string): Uint8Array =>
  encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
const reply = (...pieces: string[]): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const text of pieces) controller.enqueue(piece(text));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }),
  );
const anam = { type: 'anam' as const, session_token: 'local-secret' };
let adapter: ClientAdapter;
let media: ReturnType<typeof conformanceContext>;
let request: ReturnType<typeof vi.fn<typeof fetch>>;
let heard: AdapterEvents['transcript'][];
const last = (): AdapterEvents['transcript'] | undefined => heard[heard.length - 1];

async function start(mode: 'hands_free' | 'push_to_talk'): Promise<HTMLInputElement> {
  adapter = await localAdapters({ baseUrl: '/persona/', fetch: request }).anam();
  adapter.events.on('transcript', (turn) => heard.push(turn));
  media.context.inputMode = mode;
  media.context.micMuted = mode === 'push_to_talk';
  await adapter.start(anam, media.context);
  const input = document.querySelector('input');
  if (!input) throw new Error('Missing input');
  return input;
}
beforeEach(() => {
  heard = [];
  media = conformanceContext();
  document.body.append(media.context.videoEl);
  request = vi.fn<typeof fetch>(() => Promise.resolve(reply('Hello', ' there')));
});
afterEach(async () => {
  await adapter.stop();
  expect(document.querySelector('form')).toBeNull();
  media.context.videoEl.remove();
});

describe('local mode', () => {
  it('answers typed text on Enter when hands-free', async () => {
    const input = await start('hands_free');
    input.value = 'Hi';
    input.form?.requestSubmit();
    await vi.waitFor(() => {
      expect(last()).toMatchObject({ role: 'assistant', final: true });
    });
    expect(request).toHaveBeenCalledWith(
      '/persona/local/say',
      expect.objectContaining({ body: JSON.stringify({ call: 'local-secret', text: 'Hi' }) }),
    );
    expect(heard[0]).toMatchObject({ role: 'user', text: 'Hi', final: true });
    expect(last()).toMatchObject({ role: 'assistant', text: 'Hello there', final: true });
    expect(input.value).toBe('');
  });

  it('in push to talk is heard while held and answers only the committed turn', async () => {
    const input = await start('push_to_talk');
    input.value = 'Hi';
    input.form?.requestSubmit();
    expect(heard).toHaveLength(0);
    void adapter.setMicMuted(false);
    expect(heard).toMatchObject([{ role: 'user', text: 'Hi' }]);
    expect(request).not.toHaveBeenCalled();
    void adapter.sendUserMessage('Hi');
    expect(request).toHaveBeenCalledOnce();
  });

  it('stops the answer when interrupted and marks it', async () => {
    let cancelled = false;
    request.mockImplementation((_url, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(piece('Half'));
          init?.signal?.addEventListener('abort', () => {
            cancelled = true;
            controller.error(new DOMException('Aborted', 'AbortError'));
          });
        },
      });
      return Promise.resolve(new Response(body));
    });
    const failures = vi.fn();
    await start('hands_free');
    adapter.events.on('failure', failures);
    void adapter.sendUserMessage('Hi');
    await vi.waitFor(() => {
      expect(heard).toHaveLength(1);
    });
    adapter.interrupt();
    await vi.waitFor(() => {
      expect(last()).toMatchObject({ text: 'Half', final: true, interrupted: true });
    });
    expect(cancelled).toBe(true);
    expect(failures).not.toHaveBeenCalled();
  });

  it('reports a server that does not run local mode', async () => {
    request.mockResolvedValue(new Response(null, { status: 404 }));
    await start('hands_free');
    const failures = vi.fn();
    adapter.events.on('failure', failures);
    void adapter.sendUserMessage('Hi');
    await vi.waitFor(() => {
      expect(failures).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'local_answer_failed', detail: 'HTTP 404' }),
      );
    });
  });

  it('reports a lost local request as a connection failure', async () => {
    request.mockRejectedValue(new TypeError('Failed to fetch'));
    await start('hands_free');
    const failures = vi.fn();
    adapter.events.on('failure', failures);
    void adapter.sendUserMessage('Hi');
    await vi.waitFor(() => {
      expect(failures).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'local_answer_failed', transport: true }),
      );
    });
  });

  it('says the words of the application without asking the server', async () => {
    await start('hands_free');
    const speaking: boolean[] = [];
    adapter.events.on('speaking', (value) => speaking.push(value.speaking));
    void adapter.say?.('Are you still there?');
    expect(heard).toMatchObject([
      { role: 'assistant', text: 'Are you still there?', final: true, interrupted: false },
    ]);
    expect(speaking).toEqual([true, false]);
    expect(request).not.toHaveBeenCalled();
  });

  it('keeps the call alive and offers no camera', async () => {
    vi.useFakeTimers();
    const frame = vi.fn();
    await start('hands_free');
    adapter.events.on('videoFrame', frame);
    vi.advanceTimersByTime(3000);
    vi.useRealTimers();
    expect(frame).toHaveBeenCalledTimes(3);
    expect(adapter.setCameraEnabled(true)).toEqual({ supported: false });
  });
});
