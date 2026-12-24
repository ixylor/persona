import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FakeAdapter, PersonaClient, type SessionGrant } from '@ixylor/persona';
import { PersonaProvider, PersonaRoom, usePersonaSession, usePushToTalk } from '../src';
import {
  ConformanceStream,
  ConformanceTrack,
} from '../../client/test/conformance/adapter.conformance';
import { answer } from './turn-answer';

const grant: SessionGrant = {
  session_id: 'ps_ptt_react',
  persona: 'demo',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  credentials: { type: 'anam', session_token: 'fake' },
  client_config: {
    start_timeout_ms: 5000,
    media_stall_ms: 10000,
    input_mode: 'push_to_talk',
    camera_to_provider: false,
  },
};
let adapter: FakeAdapter;
let client: PersonaClient;
let turnBodies: unknown[];
beforeEach(() => {
  adapter = new FakeAdapter({ reply: 'Nice to meet you.' });
  turnBodies = [];
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(
        async ({ audio }: MediaStreamConstraints) =>
          new ConformanceStream(audio ? [new ConformanceTrack()] : []) as unknown as MediaStream,
      ),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/turn')) turnBodies.push(JSON.parse(init?.body as string));
    return {
      ok: true,
      status: 200,
      json: async () => (url.endsWith('/sessions') ? grant : answer(url, init)),
    };
  });
  client = new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: { anam: () => adapter, tavus: () => new FakeAdapter() },
  });
});
afterEach(() => cleanup());

/** Mic open/close commands the session sent to the provider since the last reset. */
function micCommands(): string[] {
  return adapter.calls.filter((call) => call.startsWith('mute:'));
}
async function startRoom(props: Partial<React.ComponentProps<typeof PersonaRoom>> = {}) {
  render(
    <PersonaProvider client={client}>
      <PersonaRoom persona="demo" {...props} />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  const hold = await screen.findByRole('button', { name: 'Hold to talk' });
  await act(async () => {});
  adapter.calls.length = 0;
  return hold;
}
function heard(text: string, final: boolean, id = 'u1') {
  act(() => {
    adapter.emit('transcript', {
      id,
      role: 'user',
      text,
      final,
      interrupted: false,
      provider: 'anam',
    });
  });
}

it('adopts the session input mode when no initial mode is given', async () => {
  await startRoom();
  expect(screen.getByRole('button', { name: 'Use hands free' })).toBeVisible();
  expect(turnBodies).toEqual([{ action: 'mode', mode: 'push_to_talk' }]);
});

it('holds with Space, ignores repeats and typing targets, and marks the button pressed', async () => {
  const hold = await startRoom();
  fireEvent.keyDown(window, { code: 'Space' });
  fireEvent.keyDown(window, { code: 'Space', repeat: true });
  expect(hold).toHaveAttribute('aria-pressed', 'true');
  fireEvent.keyUp(window, { code: 'Space' });
  expect(hold).toHaveAttribute('aria-pressed', 'false');
  const input = document.createElement('input');
  document.body.append(input);
  fireEvent.keyDown(input, { code: 'Space' });
  fireEvent.keyUp(input, { code: 'Space' });
  input.remove();
  expect(micCommands()).toEqual(['mute:false', 'mute:true']);
});

it('ignores Space typed into an element with the textbox role', async () => {
  await startRoom();
  const box = document.createElement('div');
  box.setAttribute('role', 'textbox');
  box.tabIndex = 0;
  document.body.append(box);
  fireEvent.keyDown(box, { code: 'Space' });
  box.remove();
  expect(micCommands()).toEqual([]);
});

it('does not let a click on the talk button end a Space hold', async () => {
  const hold = await startRoom();
  fireEvent.keyDown(window, { code: 'Space' });
  fireEvent.pointerDown(hold);
  fireEvent.pointerUp(hold);
  expect(micCommands()).toEqual(['mute:false']);
  fireEvent.keyUp(window, { code: 'Space' });
  expect(micCommands()).toEqual(['mute:false', 'mute:true']);
});

it('keeps a pointer hold when the pointer leaves and releases it anywhere on the page', async () => {
  const hold = await startRoom();
  fireEvent.pointerDown(hold);
  fireEvent.pointerLeave(hold);
  fireEvent.keyUp(window, { code: 'Space' });
  expect(micCommands()).toEqual(['mute:false']);
  fireEvent.pointerUp(document.body);
  expect(micCommands()).toEqual(['mute:false', 'mute:true']);
});

it('toggles the hold with taps on touch screens', async () => {
  const hold = await startRoom();
  fireEvent.pointerDown(hold, { pointerType: 'touch' });
  fireEvent.pointerUp(hold, { pointerType: 'touch' });
  expect(hold).toHaveAttribute('aria-pressed', 'true');
  fireEvent.pointerDown(hold, { pointerType: 'touch' });
  expect(hold).toHaveAttribute('aria-pressed', 'false');
  expect(micCommands()).toEqual(['mute:false', 'mute:true']);
});

it('releases the hold when the window loses focus or the tab is hidden', async () => {
  await startRoom();
  fireEvent.keyDown(window, { code: 'Space' });
  fireEvent.blur(window);
  fireEvent.keyDown(window, { code: 'Space' });
  fireEvent.keyUp(window, { code: 'Space' });
  fireEvent.keyDown(window, { code: 'Space' });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  fireEvent(document, new Event('visibilitychange'));
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  fireEvent(document, new Event('visibilitychange'));
  expect(micCommands()).toEqual([
    'mute:false',
    'mute:true',
    'mute:false',
    'mute:true',
    'mute:false',
    'mute:true',
  ]);
});

it('holds with Enter on the focused talk button', async () => {
  const hold = await startRoom();
  fireEvent.keyDown(hold, { code: 'Enter' });
  fireEvent.keyDown(hold, { code: 'Enter', repeat: true });
  fireEvent.keyUp(hold, { code: 'Enter' });
  expect(micCommands()).toEqual(['mute:false', 'mute:true']);
});

it('leaves Space alone in hands free mode', async () => {
  await startRoom();
  await userEvent.click(screen.getByRole('button', { name: 'Use hands free' }));
  const event = new KeyboardEvent('keydown', { code: 'Space', cancelable: true, bubbles: true });
  window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(screen.queryByRole('button', { name: 'Hold to talk' })).toBeNull();
});

it('shows a live caption while held, Sending while settling, then one user entry and the reply', async () => {
  await startRoom();
  fireEvent.keyDown(window, { code: 'Space' });
  heard('hello', true, 'u1');
  heard('there my fr', false, 'u2');
  const caption = screen.getByRole('status', { name: 'Push to talk' });
  expect(caption).toHaveTextContent('hello there my fr');
  fireEvent.keyUp(window, { code: 'Space' });
  expect(caption).toHaveTextContent('Sending…');
  heard('there my friend', true, 'u2');
  const log = screen.getByRole('log', { name: 'Transcript' });
  await waitFor(() => expect(log).toHaveTextContent('You: hello there my friend'));
  await waitFor(() => expect(log).toHaveTextContent('Avatar: Nice to meet you.'));
  expect(log.querySelectorAll('p')).toHaveLength(2);
  expect(adapter.calls.filter((call) => call.startsWith('user:'))).toEqual([
    'user:hello there my friend',
  ]);
  await waitFor(() => expect(caption).toHaveTextContent(''));
});

it('tells the user when a hold caught nothing, then clears the notice', async () => {
  await startRoom();
  fireEvent.keyDown(window, { code: 'Space' });
  fireEvent.keyUp(window, { code: 'Space' });
  const caption = screen.getByRole('status', { name: 'Push to talk' });
  // The room first waits up to two seconds for text that arrives late.
  await waitFor(() => expect(caption).toHaveTextContent("Didn't catch that"), { timeout: 4000 });
  await waitFor(() => expect(caption).toHaveTextContent(''), { timeout: 3000 });
  expect(turnBodies.filter((body) => (body as { action: string }).action === 'commit')).toEqual([]);
});

it('exposes press, release and the turn through the hook for custom UIs', async () => {
  let api: ReturnType<typeof usePushToTalk> | undefined;
  function Custom() {
    const { connect } = usePersonaSession();
    api = usePushToTalk();
    return (
      <button type="button" onClick={() => void connect('demo')}>
        Go
      </button>
    );
  }
  render(
    <PersonaProvider client={client}>
      <Custom />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Go' }));
  await waitFor(() => expect(adapter.calls).toContain('start'));
  await waitFor(() => expect(turnBodies).toHaveLength(1));
  act(() => api?.press());
  act(() => api?.press());
  heard('custom words', true);
  expect(api?.turn).toEqual(expect.objectContaining({ state: 'listening', text: 'custom words' }));
  act(() => api?.release());
  await waitFor(() => expect(api?.turn?.state).toBe('committed'));
  expect(adapter.calls).toContain('user:custom words');
});

it('leaves Space available to the page before a push-to-talk session starts', () => {
  render(
    <PersonaProvider client={client}>
      <PersonaRoom initialInputMode="push_to_talk" />
    </PersonaProvider>,
  );
  expect(fireEvent.keyDown(window, { code: 'Space' })).toBe(true);
});
it('discards a released turn when Escape is pressed while settling', async () => {
  const hold = await startRoom();
  fireEvent.keyDown(window, { code: 'Space' });
  heard('still settling', false);
  fireEvent.keyUp(window, { code: 'Space' });
  expect(hold).toHaveAttribute('aria-pressed', 'false');
  expect(fireEvent.keyDown(window, { code: 'Escape' })).toBe(false);
  heard('late final', true);
  expect(screen.getByRole('log', { name: 'Transcript' })).not.toHaveTextContent('late final');
  expect(turnBodies).toEqual([
    { action: 'mode', mode: 'push_to_talk' },
    expect.objectContaining({ action: 'hold' }),
  ]);
});
it('announces that a rejected user message can be tried again', async () => {
  vi.spyOn(adapter, 'sendUserMessage').mockRejectedValueOnce(new Error('send failed'));
  await startRoom();
  fireEvent.keyDown(window, { code: 'Space' });
  heard('try again', true);
  fireEvent.keyUp(window, { code: 'Space' });
  await waitFor(() =>
    expect(screen.getByRole('status', { name: 'Push to talk' })).toHaveTextContent('Try again'),
  );
  expect(screen.getByRole('log', { name: 'Transcript' })).not.toHaveTextContent('try again');
});

it('talks with Space right after Start instead of pressing End', async () => {
  const hold = await startRoom();
  const user = userEvent.setup();
  expect(screen.getByRole('button', { name: 'End' })).not.toHaveFocus();
  await user.keyboard('[Space>]');
  expect(hold).toHaveAttribute('aria-pressed', 'true');
  await user.keyboard('[/Space]');
  expect(screen.getByRole('button', { name: 'End' })).toBeVisible();
  expect(micCommands()).toEqual(['mute:false', 'mute:true']);
});
it('talks with Space right after choosing push to talk instead of switching back', async () => {
  await startRoom();
  await userEvent.click(screen.getByRole('button', { name: 'Use hands free' }));
  await userEvent.click(screen.getByRole('button', { name: 'Use push to talk' }));
  await act(async () => {});
  const user = userEvent.setup();
  await user.keyboard('[Space>]');
  expect(screen.getByRole('button', { name: 'Hold to talk' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await user.keyboard('[/Space]');
  expect(screen.getByRole('button', { name: 'Use hands free' })).toBeVisible();
});

it('keeps Space for talking when the browser blocks sound at the start', async () => {
  adapter = new FakeAdapter({ autoplayBlocked: true });
  render(
    <PersonaProvider client={client}>
      <PersonaRoom persona="demo" />
    </PersonaProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  expect(await screen.findByRole('button', { name: 'Hold to talk' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'End' })).not.toHaveFocus();
});
it('does not put Space on Cancel while the provider is switched', async () => {
  const stalled = new FakeAdapter({ start: 'stall' });
  client = new PersonaClient({
    baseUrl: '/persona',
    fetch: vi.fn(async (url: string, init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.endsWith('/sessions')
          ? grant
          : url.endsWith('/failover')
            ? { ...grant, attempt: 2, remaining: [] }
            : answer(url, init),
    })) as unknown as typeof fetch,
    adapterFactories: {
      anam: vi.fn().mockReturnValueOnce(adapter).mockReturnValue(stalled) as never,
    },
  });
  const hold = await startRoom();
  hold.focus();
  act(() => adapter.emit('failure', { provider: 'anam', kind: 'webrtc_failure' }));
  const cancel = await screen.findByRole('button', { name: 'Cancel' });
  await act(async () => {});
  expect(cancel).not.toHaveFocus();
});
