/** Counterpart of `test_provider_trouble.py`: late, lost and repeated requests, and providers that hang. */
import { describe, expect, it, vi } from 'vitest';
import { buildPersona, PersonaServer, type BrainContext, type Persona } from '../src/index';
import { repeats } from '../src/brain-runs';
import { HttpStatusError, ProviderResponse } from '../src/http';
import { stripPerception } from '../src/marker';
import { addSeconds, newAttempt } from '../src/models';
import { AnamAdapter } from '../src/providers/anam';
import { TavusAdapter } from '../src/providers/tavus';
import { FakeProviderAdapter } from '../src/testing';
import {
  ANAM_ID,
  build,
  coach,
  DetachedStore,
  errorOf,
  Gate,
  never,
  pause,
  recordingBrain,
  spoken,
  until,
  type Call,
  type Harness,
} from './kit';

const talkMode = { persona: { input: { mode: 'push_to_talk' } } };
const says = (text: string): { brain: (ctx: BrainContext) => AsyncGenerator<string, void> } =>
  recordingBrain(text);
const runsOf = (h: Harness): Harness['server']['calls']['core']['state']['runs'] =>
  h.server.calls.core.state.runs;
const repliesOf = async (call: Call): Promise<[string, boolean][]> =>
  (await call.history())
    .filter(({ role }) => role === 'assistant')
    .map(({ text, interrupted }) => [text, interrupted]);

describe('push to talk out of order', () => {
  it('never gives an old browser the previous reply for new words', async () => {
    const h = await build({ ...talkMode, ...says('The old answer') });
    const call = await h.call();
    await call.commit('First question');
    await call.ask('First question');
    for (const answer of [
      await call.ask('Something entirely different'),
      await call.complain('Something entirely different'),
      await call.ask('**Inaudible**'),
    ])
      expect(spoken(answer)).toBe('');
    // The same words, or a part of them, are still the committed turn.
    expect(spoken(await call.ask('First'))).toBe('The old answer');
  });

  it('ignores a hold that arrives after its own commit', async () => {
    const h = await build({ ...talkMode, ...says('My answer') });
    const call = await h.call();
    await call.commit('Question');
    await call.ask('Question');
    await call.hold('t1');
    expect(spoken(await call.complain('Question'))).toBe('My answer');
  });

  it('ignores a hold that a newer one overtook', async () => {
    const h = await build({ ...talkMode, ...says('My answer') });
    const call = await h.call();
    await call.hold('t2', 2);
    await call.commit('Question', 't2');
    await call.ask('Question');
    await call.hold('cancelled', 1);
    expect(spoken(await call.ask('Question'))).toBe('My answer');
  });

  it('retires an older commit when a later one is answered', async () => {
    const h = await build({ ...talkMode, ...says('Answer') });
    const call = await h.call();
    await call.commit('First', 't1');
    await call.commit('Second', 't2');
    expect(spoken(await call.ask('Second'))).toBe('Answer');
    expect(spoken(await call.ask('First'))).toBe('');
  });

  it('records a turn that a new hold overtook, but does not answer it', async () => {
    const h = await build({ ...talkMode, ...says('Answer') });
    const call = await h.call();
    await call.hold('t1', 1);
    await call.commit('First', 't1');
    await call.hold('t2', 2);
    expect(spoken(await call.ask('First'))).toBe('');
    await call.commit('Second', 't2');
    expect(spoken(await call.ask('Second'))).toBe('Answer');
    expect((await call.history()).map(({ text }) => text)).toEqual(['First', 'Second', 'Answer']);
    await h.idle();
    expect(h.turns.map(({ text }) => text)).toEqual(['First', 'Second', 'Answer']);
  });

  it.each(['t1', 't2'])('answers the newest commit of the same words (%s again)', async (again) => {
    const h = await build({ ...talkMode, ...says('Answer') });
    const call = await h.call();
    await call.hold('t1', 1);
    await call.commit('Yes', 't1');
    await call.hold('t2', 2);
    // Either a second "Yes", or the second hold is cancelled and the first turn sent again.
    await call.commit('Yes', again);
    expect(spoken(await call.ask('Yes'))).toBe('Answer');
  });

  it('admits a very long turn', async () => {
    const { seen, brain } = recordingBrain('Hello');
    const h = await build({ ...talkMode, brain });
    const call = await h.call();
    await call.commit('word '.repeat(5000));
    expect(spoken(await call.ask('word '.repeat(5000)))).toBe('Hello');
    expect(seen[0]?.messages.at(-1)?.content.length).toBeLessThanOrEqual(16_000);
  });
});

describe('a committed turn whose request the provider dropped', () => {
  const text = 'I would like a raise';

  it('gets its finished reply again, not a new one', async () => {
    const { seen, brain } = recordingBrain('The answer');
    const h = await build({ ...talkMode, brain });
    const call = await h.call();
    await call.commit(text);
    const reply = await call.open(text);
    await reply.next();
    expect(await reply.next()).toContain('The answer');
    // The brain is done, but the provider leaves before it read the end.
    const reading = reply.next();
    await until(() => !runsOf(h).answering(call.id));
    await reading;
    const generation = runsOf(h).committed(call.id);
    if (generation) runsOf(h).dropped(generation);
    vi.spyOn(runsOf(h), 'committed').mockReturnValue(null);
    expect(spoken(await call.ask(text))).toBe('The answer');
    expect(seen).toHaveLength(1);
    expect((await call.history()).map(({ role }) => role)).toEqual(['user', 'assistant']);
  });

  it.each([text, 'I would like'])('is answered when it asks again with %j', async (repeat) => {
    let asked = 0;
    const h = await build({
      ...talkMode,
      async *brain() {
        asked += 1;
        if (asked === 1) await never;
        yield 'The answer';
      },
    });
    const call = await h.call();
    await call.commit(text);
    const reply = await call.open(text);
    const reading = reply.rest();
    await until(() => asked);
    reply.leave();
    await reading;
    await until(() => !runsOf(h).answering(call.id));
    expect(spoken(await call.ask(repeat))).toBe('The answer');
    expect((await call.history()).map((turn) => turn.text)).toEqual([text, 'The answer']);
    // Once only: a third request is noise again.
    expect(spoken(await call.ask('something else'))).toBe('');
  });

  it('is not brought back after a failover', async () => {
    const h = await build({ ...talkMode, ...says('Old provider') });
    const call = await h.call();
    await call.commit('Question');
    await call.ask('Question');
    const generation = runsOf(h).committed(call.id);
    await runsOf(h).cancelSession(call.id);
    if (generation) runsOf(h).dropped(generation);
    expect(spoken(await call.ask('Question'))).toBe('');
  });
});

it('recognises a repeat in any language', () => {
  expect(repeats('加薪', '我想要加薪')).toBe(true);
  expect(repeats('你好', '我想要加薪')).toBe(false);
  expect(repeats('rais', 'I want a raise')).toBe(false);
  expect(repeats('sí', 'así')).toBe(false);
  expect(repeats('sí', 'así que sí')).toBe(true);
  expect(repeats('...', 'anything')).toBe(true);
});

describe('perception blocks', () => {
  it('are removed before a long text is cut', async () => {
    const { seen, brain } = recordingBrain('ok');
    const call = await (await build({ order: ['tavus'], brain })).call();
    const text = `Hello <camera_timeline>${'secret '.repeat(20_000)}`;
    await call.ask(`${text}</camera_timeline>`);
    await call.ask(text);
    expect(seen.map(({ messages }) => messages.at(-1)?.content)).toEqual(['Hello']);
    expect(JSON.stringify(await call.history())).not.toContain('secret');
  });

  it('alone are not something the user said', async () => {
    const { seen, brain } = recordingBrain('ok');
    const call = await (await build({ order: ['tavus'], brain })).call();
    expect(spoken(await call.ask('<user_mood>calm</user_mood>'))).toBe('');
    expect([seen, await call.history()]).toEqual([[], []]);
  });

  it('are found in linear time', () => {
    expect(stripPerception('a <user_mood>x</user_mood> b <user_mood>y</user_mood>')).toBe('a  b');
    expect(stripPerception('1 < 2 <user_a>open')).toBe('1 < 2 <user_a>open');
    expect(stripPerception('<user_a>1<user_b>2</user_b>3</user_a>4')).toBe('4');
    const began = performance.now();
    stripPerception('<user_a>'.repeat(20_000) + '</user_b>'.repeat(20_000));
    stripPerception(Array.from({ length: 40_000 }, (_, i) => `<user_${i}>`).join(''));
    stripPerception('<user_a></user_a>'.repeat(20_000));
    expect(performance.now() - began).toBeLessThan(2000);
  });
});

describe('a reply that is cut off', () => {
  it('is stored at once although the brain ignores its signal', async () => {
    const gate = new Gate();
    let isSpeaking = false;
    const h = await build({
      async *brain() {
        yield 'Partly said';
        isSpeaking = true;
        await gate.opened;
        yield ' and too late';
      },
    });
    const call = await h.call();
    const asked = call.ask('One');
    await until(() => isSpeaking);
    await runsOf(h).cancelSession(call.id, 50);
    expect(await repliesOf(call)).toEqual([['Partly said', true]]);
    gate.open();
    await asked;
    expect(await repliesOf(call)).toEqual([['Partly said', true]]);
  });

  it('is interrupted although the brain ends as if it was done', async () => {
    let isSpeaking = false;
    const h = await build({
      async *brain(ctx: BrainContext) {
        yield 'Half an ans';
        isSpeaking = true;
        await new Promise((resolve) => {
          ctx.signal.addEventListener('abort', resolve);
        });
      },
      brainIdleTimeoutSeconds: 0.05,
    });
    const call = await h.call();
    const asked = call.ask('One');
    await until(() => isSpeaking);
    await runsOf(h).supersede(call.id);
    await asked;
    await call.ask('Two'); // this one runs into the time limit
    expect(await repliesOf(call)).toEqual([
      ['Half an ans', true],
      ['Half an ans', true],
    ]);
  });

  it('stays complete when only saving it is slow', async () => {
    const h = await build(says('Complete'));
    const call = await h.call();
    const gate = new Gate();
    const append = h.server.store.appendTurn.bind(h.server.store);
    let isSaving = false;
    vi.spyOn(h.server.store, 'appendTurn').mockImplementation(async (id, turn) => {
      if (turn.role === 'assistant') {
        isSaving = true;
        await gate.opened;
      }
      await append(id, turn);
    });
    const asked = call.ask('One');
    await until(() => isSaving);
    const superseding = runsOf(h).supersede(call.id, 20);
    await pause(40);
    gate.open();
    await superseding;
    await asked;
    expect(await repliesOf(call)).toEqual([['Complete', false]]);
    await h.idle();
    expect(h.turns.map(({ role, interrupted }) => [role, interrupted])).toEqual([
      ['user', false],
      ['assistant', false],
    ]);
  });
});

/** A call that moved to Tavus while the stop of its Anam call is still open. */
async function onSecondProvider(h: Harness, anamId: string | null = ANAM_ID): Promise<Call> {
  const call = await h.call();
  const session = await call.session();
  const [first] = session.attempts;
  if (!first) throw new Error('No attempt');
  first.providerSessionId = anamId;
  first.stopState = 'pending';
  session.needsCleanup = true;
  session.provider = 'tavus';
  session.attempts.push({
    ...newAttempt('tavus', h.clock.now),
    providerSessionId: 'live-tavus',
    created: true,
  });
  await h.server.store.update(session);
  return call;
}

describe('a provider that cannot be reached', () => {
  it('does not keep the current call running', async () => {
    const h = await build();
    h.server.setTimings({ cleanupDeadlineMs: 50 });
    const call = await onSecondProvider(h);
    h.anam.stopGate = new Gate();
    expect(await h.server.endSession(call.id)).toBe('pending');
    expect(h.tavus.stopped).toEqual(['live-tavus']);
  });

  it('does not hold up the stops of a shutdown', async () => {
    const h = await build({ maxConcurrentSessions: 20 });
    h.server.setTimings({ shutdownMs: 100, hooksDrainMs: 10 });
    h.anam.stopGate = new Gate();
    for (let i = 0; i < 9; i += 1) {
      const session = await (await h.call()).session();
      if (session.attempts[0]) session.attempts[0].providerSessionId = `a${i}`;
    }
    h.server.setPersona(coach({ failover: { order: ['tavus'] } }));
    await h.call();
    await h.server.stop();
    expect(h.tavus.stopped).toEqual(['c1']);
    expect(h.logs.has('shutdown.drain.failed')).toBe(true);
    expect(h.logs.first('shutdown.drain.incomplete').fields.session_ids).toHaveLength(9);
  });

  it('does not hold up a shutdown while a reported call is checked', async () => {
    const h = await build();
    h.server.setTimings({ claimDelaysMs: [0], shutdownMs: 200, hooksDrainMs: 10 });
    const call = await onSecondProvider(h, null);
    h.anam.verifyError = new Error('not yet');
    expect((await call.register()).status).toBe(503);
    h.anam.verifyError = null;
    let isChecking = false;
    vi.spyOn(h.anam, 'ownedAttempt').mockImplementation(() => {
      isChecking = true;
      return pause(100).then(() => null);
    });
    await until(() => isChecking);
    await h.server.stop();
    expect(h.tavus.stopped).toEqual(['live-tavus']);
  });

  it('is left for the next one when the account has no credit', async () => {
    for (const [broke, other] of [
      ['anam', 'tavus'],
      ['tavus', 'anam'],
    ] as const) {
      const h = await build({ order: [broke, other] });
      const url = 'https://provider.invalid/';
      const response = new ProviderResponse('POST', url, 402, new Headers(), '');
      h[broke].startError = new HttpStatusError('402', 'POST', url, response);
      const real =
        broke === 'anam' ? new AnamAdapter({ apiKey: 'k' }) : new TavusAdapter({ apiKey: 'k' });
      vi.spyOn(h[broke], 'classifyError').mockImplementation(() =>
        real.classifyError(h[broke].startError),
      );
      expect((await h.call()).grant.provider).toBe(other);
      expect(h.logs.first('provider.start.failed').fields).toMatchObject({
        provider: broke,
        status_code: 402,
        error_class: 'HttpStatusError',
      });
    }
  });
});

describe('reported calls', () => {
  it('are each checked once in the background', async () => {
    const h = await build();
    h.server.setTimings({ claimDelaysMs: [1] });
    const call = await h.call();
    h.anam.verifyError = new Error('not yet');
    const second = '11111111-2222-4333-8444-555555555555';
    await call.register();
    h.clock.advance(3);
    await call.register(second);
    await call.register(second);
    expect(h.server.calls.core.state.claims.size).toBe(2);
    h.anam.verifyError = null;
    await until(() => h.server.calls.core.state.claims.size === 0);
    expect(h.logs.all('security.provider_session.foreign_rejected')).toHaveLength(2);
  });

  it('are given up after the last try or an unexpected failure', async () => {
    const h = await build();
    h.server.setTimings({ claimDelaysMs: [1, 1] });
    const call = await h.call();
    h.anam.verifyError = new Error('never');
    await call.register();
    await until(() => h.server.calls.core.state.claims.size === 0);
    expect(h.anam.verified).toBe(3);
    h.clock.advance(3);
    await call.register();
    vi.spyOn(h.server.store, 'get').mockRejectedValue(new Error('store down'));
    await until(() => h.logs.has('provider_session.claim_failed'));
    vi.restoreAllMocks();
  });
});

describe('a store that fails', () => {
  it('delays the "ended" event until the end is stored', async () => {
    const h = await build();
    const call = await h.call();
    const update = vi.spyOn(h.server.store, 'update').mockRejectedValue(new Error('down'));
    for (let i = 0; i < 2; i += 1)
      await expect(h.server.endSession(call.id)).rejects.toThrow('down');
    expect(await h.eventNames()).not.toContain('ended');
    update.mockRestore();
    await h.server.endSession(call.id);
    await h.server.endSession(call.id);
    expect((await h.eventNames()).filter((name) => name === 'ended')).toHaveLength(1);
  });

  it('never keeps a call running at shutdown', async () => {
    const h = await build({
      async *brain() {
        yield 'Partly';
        await never;
      },
    });
    const call = await onSecondProvider(h);
    const asked = call.ask('One');
    await until(() => runsOf(h).answering(call.id));
    vi.spyOn(h.server.store, 'appendTurn').mockRejectedValue(new Error('down'));
    await h.server.stop();
    await asked;
    expect(h.tavus.stopped).toEqual(['live-tavus']);
    expect(h.logs.has('brain.finalize.failed')).toBe(true);
  });

  it('does not stop the watchdog from ending the call later', async () => {
    const h = await build({ order: ['tavus'], store: new DetachedStore() });
    const call = await h.call();
    const update = vi.spyOn(h.server.store, 'update').mockRejectedValue(new Error('down'));
    h.tavus.stopErrors.set('c1', new Error('down'));
    await expect(h.server.endSession(call.id)).rejects.toThrow('down');
    // For the store it still runs, but it must not start a provider again.
    expect((await call.failover('tavus', 'manual')).status).toBe(410);
    expect((await call.beat()).status).toBe(410);
    update.mockRestore();
    h.tavus.stopErrors.clear();
    await h.sweep();
    expect((await call.session()).status).toBe('ended');
    expect(h.tavus.stopped).toEqual(['c1']);
    expect((await h.eventNames()).filter((name) => name === 'ended')).toHaveLength(1);
    expect((await h.event('ended')).reason).toBe('end_retried');
  });
});

describe('limits per user', () => {
  const persona: Persona = buildPersona({
    prompt: 'p',
    providers: ['anam'],
    anam: { avatarId: 'a', voiceId: 'v' },
  });

  it('forgive one call that was never opened, not two', async () => {
    const adapter = new FakeProviderAdapter('anam', { tokenOnly: true });
    const h = await build({ personas: [], adapters: { anam: adapter }, maxSessionsPerUser: 1 });
    for (let i = 0; i < 2; i += 1) {
      const grant = await h.server.createSession(persona, { userId: 'u1' });
      await h.server.endSession(grant.sessionId);
    }
    await expect(h.server.createSession(persona, { userId: 'u1' })).rejects.toMatchObject({
      code: 'user_session_limit',
      httpStatus: 429,
    });
    await h.server.createSession(persona, { userId: 'u2' });
  });

  it('count a call with two unopened attempts', async () => {
    const h = await build({ personas: [], maxSessionsPerUser: 1, maxConcurrentSessions: 9 });
    const grant = await h.server.createSession(persona, { userId: 'u1' });
    const session = await h.server.store.get(grant.sessionId);
    session?.attempts.push(newAttempt('anam', h.clock.now));
    await h.server.endSession(grant.sessionId);
    await expect(h.server.createSession(persona, { userId: 'u1' })).rejects.toThrow(/limit/);
  });
});

describe('a manual switch', () => {
  it('is refused when the old provider would not have time to stop', async () => {
    const h = await build();
    const call = await h.call();
    const session = await call.session();
    session.deadlineAt = addSeconds(h.clock.now, 18);
    const answer = await call.failover('anam', 'manual');
    expect([answer.status, errorOf(answer)]).toEqual([409, 'deadline_reached']);
    expect(session.attempts[0]?.stopState).toBe('none');
  });

  it('says so when the time runs out midway', async () => {
    const h = await build();
    const call = await h.call();
    const { stops } = h.server.calls.endings;
    const stopCurrent = stops.stopCurrent.bind(stops);
    vi.spyOn(stops, 'stopCurrent').mockImplementation(async (session, reason) => {
      await stopCurrent(session, reason);
      session.deadlineAt = addSeconds(h.clock.now, 5);
    });
    const answer = await call.failover('anam', 'manual');
    expect([answer.status, errorOf(answer)]).toEqual([409, 'switch_out_of_time']);
    expect((await call.session()).status).toBe('ended');
  });
});

it('refuses a huge number as the body of an end', async () => {
  const h = await build();
  const call = await h.call();
  const answer = await h.send('POST', `/sessions/${call.id}/end`, { body: '9'.repeat(6000) });
  expect(answer.status).toBe(401);
});

it('accepts the application without a provider at all', () => {
  const server = new PersonaServer({
    brain: says('x').brain,
    publicBaseUrl: 'https://host',
    brainSecret: 's',
  });
  expect(server.calls.core.adapters.size).toBe(0);
});
