/** Counterpart of `test_blockers.py`: each test checks what happens at the provider. */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PersonaServer, type PersonaServerOptions } from '../src/index';
import { verifySignature } from '../src/webhooks';
import { ANAM_ID, build, FIXTURES, Gate, sayOk, settle } from './kit';

const OTHER_ID = '11111111-2222-4333-8444-555555555555';
const TAVUS_FIRST: { order: ('anam' | 'tavus')[] } = { order: ['tavus', 'anam'] };

describe('blank secrets', () => {
  it.each(['', '   ', null])('rejects the brain secret %j', async (brainSecret) => {
    await expect(build({ brainSecret })).rejects.toThrow(/brainSecret/);
  });

  it('requires a callback secret for the real Tavus', () => {
    const options: PersonaServerOptions = {
      personas: FIXTURES,
      brain: sayOk,
      publicBaseUrl: 'https://host',
      brainSecret: 'secret',
      tavusApiKey: 'key',
      anamApiKey: 'key',
      anamLlmId: 'llm',
    };
    expect(() => new PersonaServer(options)).toThrow(/tavusCallbackSecret/);
  });

  it('never verifies a webhook with an empty secret', () => {
    const body = Buffer.from('{"event_type":"system.shutdown"}');
    const forged = createHmac('sha256', '').update(body).digest('hex');
    expect(verifySignature(body, forged, '')).toBe(false);
  });

  it('has no webhook route without a callback secret', async () => {
    const h = await build({ tavusCallbackSecret: '' });
    expect((await h.send('POST', '/webhooks/tavus', { body: '{}' })).status).toBe(404);
  });
});

describe('binding of a reported Anam call', () => {
  it('refuses a foreign call and never stops it', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.owned.set(ANAM_ID, `ps_${'f'.repeat(26)}`);
    expect((await call.register()).status).toBe(403);
    await call.post('end');
    expect(h.anam.stopped).toEqual([]);
    expect(h.logs.has('security.provider_session.foreign_rejected')).toBe(true);
  });

  it('binds our own call, also when it is reported twice, and stops it', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.owned.set(ANAM_ID, call.id);
    expect((await call.register()).status).toBe(200);
    expect((await call.register()).status).toBe(200);
    await call.post('end');
    expect(h.anam.stopped).toEqual([ANAM_ID]);
  });

  it('never changes a binding', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.owned.set(ANAM_ID, call.id).set(OTHER_ID, call.id);
    await call.register();
    expect((await call.register(OTHER_ID)).status).toBe(409);
    await call.post('end');
    expect(h.anam.stopped).toEqual([ANAM_ID]);
  });

  it('refuses a malformed id before asking the provider', async () => {
    const h = await build();
    const call = await h.call();
    expect((await call.register('../sessions/other')).status).toBe(422);
    expect(h.anam.verified).toBe(0);
  });

  it('never takes a Tavus id from the browser', async () => {
    const h = await build();
    const call = await h.call();
    const answer = await call.post('provider-session', {
      provider: 'tavus',
      provider_session_id: 'c999',
    });
    expect(answer.status).toBe(409);
    expect(h.tavus.stopped).toEqual([]);
  });

  it('answers 503 when Anam cannot say whose call it is', async () => {
    const h = await build();
    h.anam.verifyError = new Error('anam down');
    const call = await h.call();
    expect((await call.register()).status).toBe(503);
    expect(h.anam.stopped).toEqual([]);
  });

  it('stops a call that is reported after the end', async () => {
    const h = await build();
    const call = await h.call();
    await call.post('end');
    h.anam.owned.set(ANAM_ID, call.id);
    expect((await call.register()).status).toBe(200);
    expect(h.anam.stopped).toEqual([ANAM_ID]);
  });

  it('stops a call of an earlier attempt that is reported after a failover', async () => {
    const h = await build();
    const call = await h.call();
    await call.failover('anam', 'start_failed');
    h.anam.owned.set(ANAM_ID, call.id);
    h.anam.latestKey.set(call.id, (await call.session()).attempts[0]?.key ?? null);
    expect((await call.register()).status).toBe(200);
    await call.post('end');
    expect(h.anam.stopped).toEqual([ANAM_ID]);
    expect(h.tavus.stopped).toEqual(['c1']);
  });
});

describe('stops count only when confirmed', () => {
  it('goes on with a failed stop until it is confirmed', async () => {
    const h = await build(TAVUS_FIRST);
    const call = await h.call();
    h.tavus.stopFailures = 3;
    expect((await call.post('end')).body).toEqual({ ok: true, stop: 'pending' });
    expect(h.tavus.stopped).toEqual([]);
    expect((await call.session()).attempts.at(-1)?.endedAt).toBeNull();
    await h.sweep();
    expect(h.tavus.stopped).toEqual(['c1']);
    expect((await call.session()).attempts.at(-1)?.endedAt).toEqual(h.clock.now);
    expect((await call.post('end')).body).toEqual({ ok: true, stop: 'confirmed' });
  });

  it('counts an unconfirmed stop against the budget', async () => {
    const h = await build({ ...TAVUS_FIRST, maxConcurrentSessions: 1 });
    const call = await h.call();
    h.tavus.stopFailures = 3;
    await call.post('end');
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(429);
    await h.sweep();
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(200);
  });

  it('recovers from one error within the request', async () => {
    const h = await build(TAVUS_FIRST);
    const call = await h.call();
    h.tavus.stopFailures = 1;
    expect((await call.post('end')).body).toEqual({ ok: true, stop: 'confirmed' });
    expect(h.tavus.stopped).toEqual(['c1']);
  });

  it('goes on with the stop of the provider a failover left', async () => {
    const h = await build(TAVUS_FIRST);
    const call = await h.call();
    h.tavus.stopFailures = 3;
    await call.failover('tavus', 'media_stall');
    expect(h.tavus.stopped).toEqual([]);
    await h.sweep();
    await call.post('end');
    expect(h.tavus.stopped).toEqual(['c1']);
  });
});

describe('a start holds the lock of its session', () => {
  it('keeps the watchdog away from a slow start', async () => {
    const h = await build(TAVUS_FIRST);
    h.tavus.startGate = new Gate();
    const starting = h.call();
    await settle();
    h.clock.advance(31);
    const sweeping = h.sweep();
    await settle();
    h.tavus.startGate.open();
    const call = await starting;
    await sweeping;
    expect((await call.get()).body.status).toBe('active');
    expect(h.tavus.stopped).toEqual([]);
  });

  it('stops the provider when the end comes during the start', async () => {
    const h = await build(TAVUS_FIRST);
    h.tavus.startGate = new Gate();
    const starting = h.call();
    await settle();
    const [session] = await h.server.listSessions();
    const ending = h.server.endSession(session?.sessionId ?? '');
    await settle();
    h.tavus.startGate.open();
    await starting;
    expect(await ending).toBe('confirmed');
    expect(h.tavus.stopped).toEqual(['c1']);
  });
});

describe('time limit of a call', () => {
  it('is part of the grant', async () => {
    const h = await build();
    const { grant } = await h.call();
    expect(grant.max_session_seconds).toBe(900);
    expect(Date.parse(String(grant.deadline_at))).toBe(h.clock.now.getTime() + 900_000);
  });

  it('leaves only the rest of the time to the next provider', async () => {
    const h = await build();
    const call = await h.call();
    h.clock.advance(100);
    const { body } = await call.failover('anam', 'start_failed');
    expect(body.max_session_seconds).toBe(800);
    expect(h.tavus.startedPersonas.at(-1)?.maxSessionSeconds).toBe(800);
  });

  it('refuses a failover when the time is used up', async () => {
    const h = await build();
    const call = await h.call();
    h.clock.advance(895);
    const answer = await call.failover('anam', 'server_closed');
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ detail: { error: 'deadline_reached' } });
    expect(h.tavus.started).toEqual([]);
  });

  it('is enforced by the watchdog', async () => {
    const h = await build({ ...TAVUS_FIRST, heartbeatTimeoutSeconds: 10_000 });
    const call = await h.call();
    h.clock.advance(901);
    await h.sweep();
    expect((await call.get()).body.status).toBe('ended');
    expect(h.tavus.stopped).toEqual(['c1']);
  });
});
