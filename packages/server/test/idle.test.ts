/** Counterpart of `test_idle.py`. */
import { describe, expect, it } from 'vitest';
import { buildPersona, InMemoryStore, type AnamSettings, type Persona } from '../src/index';
import { newSession } from '../src/models';
import { AnamAdapter, personaVoiceDetection } from '../src/providers/anam';
import {
  build,
  coach,
  DetachedStore,
  Gate,
  TestClock,
  until,
  type Answer,
  type Call,
  type Data,
  type Harness,
} from './kit';

const IDLE = { afterSeconds: 60, endAfterSeconds: 30 };

const idleServer = (idle: unknown = IDLE, options: Data = {}): Promise<Harness> =>
  build({ order: ['tavus'], persona: { idle }, heartbeatTimeoutSeconds: 10_000, ...options });

const quiet = (call: Call, seconds: number): Promise<Answer> =>
  call.beat({ quiet_seconds: seconds });

describe('settings', () => {
  const persona = (idle?: boolean | Data, anam: AnamSettings = {}): Persona =>
    buildPersona({
      prompt: 'Coach.',
      providers: ['anam'],
      anam: { avatarId: 'a', voiceId: 'v', ...anam },
      ...(idle === undefined ? {} : { idle }),
    });

  it('are off by default', () => {
    expect(persona().idle).toBeNull();
    expect(persona(false).idle).toBeNull();
  });

  it('have comfortable times when switched on', () => {
    expect(persona(true).idle).toEqual({ afterSeconds: 180, endAfterSeconds: 120 });
  });

  it('can ask for the event alone', () => {
    expect(persona({ afterSeconds: 45, endAfterSeconds: null }).idle).toEqual({
      afterSeconds: 45,
      endAfterSeconds: null,
    });
  });

  it.each(['afterSeconds', 'endAfterSeconds'])('refuse a %s too short to answer in', (field) => {
    expect(() => persona({ [field]: 9 })).toThrow(/greater than or equal to 10/);
  });

  it('refuse an unknown name', () => {
    expect(() => persona({ seconds: 60 })).toThrow(/Extra inputs/);
  });

  it.each([
    [false, null, 180],
    [true, null, 0],
    [true, 90, 90],
    [false, 90, 90],
  ])('idle %s with own limit %s sends Anam a session limit of %i', (idle, own, sent) => {
    const configured = persona(idle, {
      voiceDetection: { silenceBeforeSessionEndSeconds: own },
    });
    const session = newSession({
      id: `ps_${'a'.repeat(26)}`,
      persona: configured,
      provider: 'anam',
    });
    const body = new AnamAdapter({ apiKey: 'k', llmId: 'l' }).tokenBody(session, configured);
    expect(body.personaConfig).toMatchObject({
      voiceDetectionOptions: { silenceBeforeSessionEndSeconds: sent },
    });
  });

  it.each([
    [true, null, 0],
    [true, 30, 30],
    [false, null, 15],
  ])('idle %s with own limit %s sends Anam a turn limit of %i', (idle, own, sent) => {
    const configured = persona(idle, { voiceDetection: { silenceBeforeSkipTurnSeconds: own } });
    expect(personaVoiceDetection(configured).hands_free.silenceBeforeSkipTurnSeconds).toBe(sent);
  });
});

describe('the clock', () => {
  it.each([InMemoryStore, DetachedStore])(
    'reports idle, then ends the call (%o)',
    async (Store) => {
      const clock = new TestClock();
      const h = await idleServer(IDLE, {
        clock: clock.read,
        store: new Store({ clock: clock.read }),
      });
      const call = await h.call();
      clock.advance(59);
      expect((await quiet(call, 59)).body).toEqual({ ok: true });
      clock.advance(2);
      expect((await quiet(call, 61)).body).toEqual({
        ok: true,
        idle: { ends_in_seconds: 30 },
        next_seconds: 2,
      });
      clock.advance(20);
      expect((await quiet(call, 81)).body.idle).toEqual({ ends_in_seconds: 10 });
      clock.advance(10);
      const over = { detail: { error: 'session_ended', reason: 'idle_timeout' } };
      const answer = await quiet(call, 91);
      expect([answer.status, answer.body]).toEqual([410, over]);
      // A browser that missed the answer is told again.
      expect((await quiet(call, 95)).body).toEqual(over);
      expect(await h.eventNames()).toEqual(['started', 'idle', 'ended']);
      expect((await h.event('idle')).endsInSeconds).toBe(30);
      expect((await h.event('ended')).reason).toBe('idle_timeout');
      await h.idle();
      expect((await call.session()).attempts[0]).toMatchObject({
        endReason: 'idle_timeout',
        stopState: 'confirmed',
      });
      expect(h.tavus.stopped).toEqual(['c1']);
    },
  );

  it('starts anew when somebody comes back', async () => {
    const h = await idleServer();
    const call = await h.call();
    h.clock.advance(65);
    await quiet(call, 65);
    h.clock.advance(25);
    expect((await quiet(call, 1)).body).toEqual({ ok: true });
    h.clock.advance(60);
    expect((await quiet(call, 61)).body.idle).toEqual({ ends_in_seconds: 30 });
    expect(await h.eventNames()).toEqual(['started', 'idle', 'active', 'idle']);
  });

  it('never ends the call when only the event is wanted', async () => {
    const h = await idleServer({ afterSeconds: 60, endAfterSeconds: null });
    const call = await h.call();
    for (const seconds of [60, 400, 800]) {
      h.clock.advance(seconds);
      expect((await quiet(call, seconds)).body.idle).toEqual({ ends_in_seconds: null });
    }
    expect(await h.eventNames()).toEqual(['started', 'idle']);
    expect((await h.event('idle')).endsInSeconds).toBeNull();
  });

  it('does nothing without the setting', async () => {
    const h = await idleServer(null);
    const call = await h.call();
    h.clock.advance(800);
    expect((await quiet(call, 800)).body).toEqual({ ok: true });
    expect(await h.eventNames()).toEqual(['started']);
  });

  it('waits for speech that is no silence, such as "are you still there?"', async () => {
    const h = await idleServer();
    const call = await h.call();
    h.clock.advance(60);
    await quiet(call, 60);
    h.clock.advance(30);
    expect((await quiet(call, 85)).body.idle).toEqual({ ends_in_seconds: 5 });
    h.clock.advance(5);
    expect((await quiet(call, 90)).status).toBe(410);
  });

  it('is not fooled by a browser clock that jumps', async () => {
    const h = await idleServer();
    const call = await h.call();
    h.clock.advance(20);
    expect((await quiet(call, 90_000)).body).toEqual({ ok: true });
    h.clock.advance(40);
    expect((await quiet(call, 90_000)).body.idle).toEqual({ ends_in_seconds: 30 });
    h.clock.advance(5);
    expect((await quiet(call, 90_000)).body.idle).toEqual({ ends_in_seconds: 25 });
  });

  it('never extends a call beyond its limit', async () => {
    const h = await idleServer();
    const call = await h.call();
    h.clock.advance(900);
    expect((await quiet(call, 0)).status).toBe(200);
    await h.sweep();
    expect((await quiet(call, 0)).body).toEqual({ detail: { error: 'session_ended' } });
    expect((await h.event('ended')).reason).toBe('deadline');
  });

  it('never promises more time than the call has', async () => {
    const h = await idleServer({ afterSeconds: 60, endAfterSeconds: 3000 });
    const call = await h.call();
    h.clock.advance(60);
    expect((await quiet(call, 60)).body.idle).toEqual({ ends_in_seconds: 840 });
  });

  it('does not take a reply that is still being written for silence', async () => {
    const gate = new Gate();
    const h = await idleServer(IDLE, {
      async *brain() {
        await gate.opened;
        yield 'Done.';
      },
    });
    const call = await h.call();
    const asked = call.ask('Look it up');
    await until(() => h.server.calls.core.state.runs.answering(call.id));
    h.clock.advance(100);
    expect((await quiet(call, 100)).body).toEqual({ ok: true });
    gate.open();
    await asked;
    expect(await h.eventNames()).not.toContain('idle');
  });

  it('gives a reply that began while idle time to finish', async () => {
    const gate = new Gate();
    const h = await idleServer(IDLE, {
      async *brain() {
        await gate.opened;
        yield 'Done.';
      },
    });
    const call = await h.call();
    h.clock.advance(60);
    await quiet(call, 60);
    const asked = call.ask('Look it up');
    await until(() => h.server.calls.core.state.runs.answering(call.id));
    h.clock.advance(100);
    expect((await quiet(call, 160)).body.idle).toEqual({ ends_in_seconds: 2 });
    gate.open();
    await asked;
  });

  it('goes on after a restart of the server', async () => {
    const clock = new TestClock();
    const store = new DetachedStore({ clock: clock.read });
    const options = { clock: clock.read, store };
    const first = await idleServer(IDLE, options);
    const call = await first.call();
    clock.advance(60);
    await quiet(call, 60);
    expect(await first.eventNames()).toEqual(['started', 'idle']);
    const second = await idleServer(IDLE, options);
    const beat = (seconds: number): Promise<Answer> =>
      second.post(`/sessions/${call.id}/heartbeat`, { quiet_seconds: seconds }, call.token);
    clock.advance(10);
    expect((await beat(70)).body.idle).toEqual({ ends_in_seconds: 20 });
    clock.advance(20);
    expect((await beat(90)).status).toBe(410);
    expect(await second.eventNames()).toEqual(['ended']);
  });

  it('leaves a browser alone that cannot tell', async () => {
    const h = await idleServer();
    const call = await h.call();
    for (let i = 0; i < 3; i += 1) {
      h.clock.advance(100);
      expect((await call.post('heartbeat')).body).toEqual({ ok: true });
    }
    expect(await h.eventNames()).toEqual(['started']);
    expect(h.logs.all('idle.browser_too_old')).toHaveLength(1);
  });

  it.each(['{"quiet_seconds": -1}', '{"quiet_seconds": NaN}', '{"quiet_seconds": 1e999}', '[]'])(
    'refuses the nonsense %s',
    async (body) => {
      const h = await idleServer();
      const call = await h.call();
      const answer = await h.send('POST', `/sessions/${call.id}/heartbeat`, {
        body,
        token: call.token,
        headers: { 'content-type': 'application/json' },
      });
      expect(answer.status).toBe(422);
      expect(answer.body.detail).toMatchObject({ error: 'invalid_request' });
    },
  );

  it('does not end a call in which somebody is speaking', async () => {
    const h = await idleServer(true, { heartbeatTimeoutSeconds: 1000 });
    const call = await h.call();
    const beat = { can_rejoin: true, live_attempt: 1 };
    h.clock.advance(180);
    await call.beat({ ...beat, quiet_seconds: 180 });
    h.clock.advance(119);
    await call.beat({ ...beat, quiet_seconds: 299 });
    h.clock.advance(2);
    const answer = await call.beat({ ...beat, quiet_seconds: 300.2, speaking: true });
    expect(answer.status).toBe(200);
  });

  it('counts a page that waits for a tap to play sound as silent', async () => {
    const h = await idleServer(true);
    const call = await h.call();
    let status = 200;
    for (let seconds = 10; seconds < 800 && status === 200; seconds += 10) {
      h.clock.advance(10);
      ({ status } = await call.beat({
        can_rejoin: true,
        quiet_seconds: seconds,
        live_attempt: 1,
        blocked: true,
      }));
    }
    expect(status).toBe(410);
    expect(await h.eventNames()).not.toContain('live');
  });
});

it('is part of a persona file', () => {
  expect(coach({ idle: true }).idle).toEqual({ afterSeconds: 180, endAfterSeconds: 120 });
});
