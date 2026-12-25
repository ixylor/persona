/** Counterpart of `test_live_findings.py`: problems only real provider calls showed. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPersona, type BrainContext, type SessionGrant } from '../src/index';
import { pttTextHash } from '../src/brain';
import { stripNoise } from '../src/marker';
import { FakeProviderAdapter } from '../src/testing';
import {
  build,
  Gate,
  recordingBrain,
  send,
  settle,
  spoken,
  until,
  type Answer,
  type Call,
  type Data,
  type Harness,
} from './kit';

const FEEDBACK = 'Validation feedback:\nPlease return text.\n\nFix the errors and try again';

/** Hold the button and release it with these words. */
async function commit(call: Call, text: string, turnId = 't1'): Promise<void> {
  const { status } = await call.post('turn', {
    action: 'commit',
    turn_id: turnId,
    text_sha256: pttTextHash(text),
  });
  expect(status).toBe(200);
}

const hold = (call: Call, turnId: string): Promise<Answer> =>
  call.post('turn', { action: 'hold', turn_id: turnId });

/** What Anam sends when it got silence: everything it heard, then its own complaint. */
async function complaint(call: Call, ...heard: string[]): Promise<Data> {
  const body = await call.brainBody('');
  const [system] = body.messages as Data[];
  return {
    ...body,
    messages: [system, ...[...heard, FEEDBACK].map((content) => ({ role: 'user', content }))],
  };
}

const talkMode = { persona: { input: { mode: 'push_to_talk' } } };

afterEach(() => {
  vi.useRealTimers();
});

describe('marks for noise', () => {
  it.each([
    ['**Inaudible** I would like a raise.', 'I would like a raise.'],
    ['Hello [inaudible] there (Inaudible)', 'Hello there'],
    ['The recording was inaudible.', 'The recording was inaudible.'],
    ['**Inaudible**', ''],
  ])('are not speech: %j', (heard, said) => {
    expect(stripNoise(heard)).toBe(said);
  });

  it.each(['hands_free', 'push_to_talk'])(
    'never reach the brain or the history (%s)',
    async (mode) => {
      const { seen, brain } = recordingBrain('Hello');
      const h = await build({ brain, persona: { input: { mode } } });
      const call = await h.call();
      const heard = '**Inaudible** I would like a raise.';
      // A 0.4.2 browser commits the text with the mark still in it.
      await commit(call, heard);
      expect(spoken(await call.ask(heard))).toBe('Hello');
      expect(seen[0]?.messages.at(-1)?.content).toBe('I would like a raise.');
      expect((await call.history())[0]?.text).toBe('I would like a raise.');
    },
  );
});

describe("Anam's complaint about silence", () => {
  it('gets the reply to the committed turn', async () => {
    const gate = new Gate();
    let isAsked = false;
    const h = await build({
      ...talkMode,
      async *brain(ctx: BrainContext) {
        isAsked = true;
        await gate.opened;
        yield `Answer to ${ctx.messages.at(-1)?.content ?? ''}`;
      },
    });
    const call = await h.call();
    await hold(call, 't1');
    expect(spoken(await call.ask('I would like'))).toBe(''); // still holding the button
    await commit(call, 'I would like a raise');
    const real = call.ask('I would like a raise');
    await until(() => isAsked);
    const retry = h.brain(await complaint(call, 'I would like'));
    await settle();
    gate.open();
    const answer = 'Answer to I would like a raise';
    expect((await Promise.all([real, retry])).map(spoken)).toEqual([answer, answer]);
    expect((await call.history()).map(({ role, text }) => [role, text])).toEqual([
      ['user', 'I would like a raise'],
      ['assistant', answer],
    ]);
  });

  it('gets silence when nothing was committed', async () => {
    const h = await build(talkMode);
    const call = await h.call();
    expect(spoken(await h.brain(await complaint(call, 'I would like')))).toBe('');
    expect(await call.history()).toEqual([]);
  });

  it('is never taken for speech in hands-free mode', async () => {
    const { seen, brain } = recordingBrain('Hello');
    const h = await build({ brain });
    const call = await h.call();
    await h.brain(await complaint(call, 'I would like a raise'));
    expect(seen[0]?.messages).toEqual([{ role: 'user', content: 'I would like a raise' }]);
    expect((await h.brain(await complaint(call))).status).toBe(400);
  });

  it('does not store a sentence twice, however late it comes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    const h = await build({ async *brain() {} });
    const call = await h.call();
    await call.ask('Hello?');
    vi.advanceTimersByTime(60_000);
    await h.brain(await complaint(call, 'Hello?'));
    expect((await call.history()).map(({ text }) => text)).toEqual(['Hello?']);
  });
});

describe('a late echo of the committed words', () => {
  const said = 'I think I deserve a raise. Really, I think so.';
  const echoes = [
    'I think I deserve a raise.', // its own transcript of the same words
    'i think i deserve',
    '**Inaudible**',
    'I', // the last sound before the button came up
    'and',
  ];
  it.each(echoes.flatMap((late) => [true, false].map((isAnswered) => [late, isAnswered] as const)))(
    '%j gets the same reply (answered before: %s)',
    async (late, isAnswered) => {
      const gate = new Gate();
      let asked = 0;
      const h = await build({
        ...talkMode,
        async *brain() {
          asked += 1;
          await gate.opened;
          yield 'The answer';
        },
      });
      const call = await h.call();
      // Only a browser that announces its holds may get the reply for words it did not commit.
      await hold(call, 't1');
      await commit(call, said);
      const real = call.ask(said);
      await until(() => asked);
      if (isAnswered) {
        gate.open();
        await real;
      }
      const echo = call.ask(late);
      await settle();
      gate.open();
      expect((await Promise.all([real, echo])).map(spoken)).toEqual(['The answer', 'The answer']);
      expect(asked).toBe(1);
      expect((await call.history()).map(({ text }) => text)).toEqual([said, 'The answer']);
    },
  );

  it('that says something new, or comes from an old browser, gets silence', async () => {
    const h = await build(talkMode);
    const call = await h.call();
    await commit(call, 'First');
    expect(spoken(await call.ask('First'))).toBe('ok');
    expect(spoken(await call.ask('Something new'))).toBe('');
  });

  it('that comes long after the turn gets silence', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    const h = await build(talkMode);
    const call = await h.call();
    await hold(call, 't1');
    await commit(call, 'First');
    await call.ask('First');
    vi.advanceTimersByTime(2600);
    expect(spoken(await call.ask('Something new'))).toBe('');
  });
});

it('gives a new hold nothing of the reply before', async () => {
  const gate = new Gate();
  let isAsked = false;
  const h = await build({
    ...talkMode,
    async *brain() {
      yield 'The old answer';
      isAsked = true;
      await gate.opened;
    },
  });
  const call = await h.call();
  await commit(call, 'First');
  const first = call.ask('First');
  await until(() => isAsked);
  expect((await hold(call, 't2')).body).toEqual({ ok: true, mode: 'push_to_talk' });
  for (const body of [
    await call.brainBody('Wait'),
    await call.brainBody('First'),
    await complaint(call, 'Wait'),
  ])
    expect(spoken(await h.brain(body))).toBe('');
  gate.open();
  await first;
});

describe('an Anam call that Anam does not show yet', () => {
  const persona = buildPersona({
    prompt: 'p',
    providers: ['anam'],
    anam: { avatarId: 'a', voiceId: 'v' },
  });
  const report = (h: Harness, grant: SessionGrant, id: string): Promise<Answer> =>
    send(h.server, 'POST', `/sessions/${grant.sessionId}/provider-session`, {
      json: { provider: 'anam', provider_session_id: id },
      token: grant.clientToken,
    });
  const tokenOf = ({ credentials }: SessionGrant): string =>
    credentials.type === 'anam' ? credentials.session_token : '';

  it('does not keep the place of its user after a quick end', async () => {
    const adapter = new FakeProviderAdapter('anam', { tokenOnly: true });
    let isListed = false;
    const ownedAttempt = adapter.ownedAttempt.bind(adapter);
    vi.spyOn(adapter, 'ownedAttempt').mockImplementation((id, sessionId) =>
      isListed ? ownedAttempt(id, sessionId) : Promise.reject(new Error('404: not yet')),
    );
    const h = await build({ personas: [], adapters: { anam: adapter }, maxSessionsPerUser: 1 });
    h.server.setTimings({ claimDelaysMs: Array<number>(50).fill(5) });
    const grant = await h.server.createSession(persona, { userId: 'u1' });
    const id = adapter.openAnamSession(tokenOf(grant));
    expect((await report(h, grant, id)).status).toBe(503); // the browser may retry, or be gone
    expect(await h.server.endSession(grant.sessionId)).toBe('pending');
    await expect(h.server.createSession(persona, { userId: 'u1' })).rejects.toMatchObject({
      code: 'user_session_limit',
    });
    isListed = true;
    await until(async () => (await h.server.listSessions()).length === 0);
    expect(adapter.stopped).toEqual(new Set([id]));
    await h.server.createSession(persona, { userId: 'u1' });
  });

  it('is never stopped when it is not ours', async () => {
    const adapter = new FakeProviderAdapter('anam', { tokenOnly: true });
    const h = await build({ personas: [], adapters: { anam: adapter } });
    h.server.setTimings({ claimDelaysMs: [2, 2] });
    const victim = await h.server.createSession(persona);
    const id = adapter.openAnamSession(tokenOf(victim));
    const attacker = await h.server.createSession(persona);
    expect((await report(h, attacker, id)).status).toBe(403);
    await h.server.endSession(attacker.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(adapter.stopped.size).toBe(0);
  });

  it('does not lock its user out when it was never opened', async () => {
    const adapter = new FakeProviderAdapter('anam', { tokenOnly: true });
    const h = await build({
      personas: [],
      adapters: { anam: adapter },
      maxSessionsPerUser: 1,
      maxConcurrentSessions: 2,
    });
    const first = await h.server.createSession(persona, { userId: 'u1' });
    await expect(h.server.createSession(persona, { userId: 'u1' })).rejects.toThrow(/limit/);
    await h.server.endSession(first.sessionId);
    const second = await h.server.createSession(persona, { userId: 'u1' });
    await h.server.endSession(second.sessionId);
  });
});

it('cuts a very long message without breaking a character', async () => {
  const { seen, brain } = recordingBrain('ok');
  const call = await (await build({ brain })).call();
  await call.ask('a'.repeat(50_000));
  expect(seen[0]?.messages.at(-1)?.content).toHaveLength(16_000);
  await call.ask('\u{1f600}'.repeat(16_001));
  expect(seen[1]?.messages.at(-1)?.content).toBe('\u{1f600}'.repeat(16_000));
});

it.each(['['.repeat(15_000), '{"client_token": "\\ud800"}', '{"client_token": 5}', 'null', ''])(
  'refuses an end with the broken body %#',
  async (body) => {
    const h = await build();
    const call = await h.call();
    expect((await h.send('POST', `/sessions/${call.id}/end`, { body })).status).toBe(401);
  },
);

it("does not take Anam's silence notice for something the user said", async () => {
  const { seen, brain } = recordingBrain('Hello');
  const h = await build({ brain });
  const call = await h.call();
  const notice = '**User has been silent for 19 seconds.**';
  const own = 'I have been silent for 19 seconds.';
  await call.ask('Hi');
  // The LLM may still pick the conversation up again.
  expect(spoken(await call.ask(notice))).toBe('Hello');
  expect(seen.at(-1)?.messages.at(-1)).toEqual({ role: 'user', content: notice });
  await call.ask(own);
  await h.idle();
  const stored = (await call.session()).history.filter(({ role }) => role === 'user');
  expect(stored.map(({ saidBy }) => saidBy)).toEqual([null, 'provider', null]);
  expect(h.turns.filter(({ role }) => role === 'user').map(({ text }) => text)).toEqual([
    'Hi',
    own,
  ]);
});
