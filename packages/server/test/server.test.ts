/** Counterpart of `test_server.py` and `test_server_edges.py`. */
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PersonaServer } from '../src/index';
import { AnamAdapter } from '../src/providers/anam';
import { TavusAdapter } from '../src/providers/tavus';
import {
  ANAM_ID,
  build,
  CALLBACK_SECRET,
  coach,
  errorOf,
  FIXTURES,
  Logs,
  Provider,
  recordingBrain,
  sayOk,
  until,
} from './kit';

const DEPLOYMENT = {
  personas: FIXTURES,
  brain: sayOk,
  publicBaseUrl: 'https://host',
  brainSecret: 'secret',
};
const REAL = {
  ...DEPLOYMENT,
  anamApiKey: 'anam',
  tavusApiKey: 'tavus',
  tavusCallbackSecret: 'callback',
};

describe('construction', () => {
  it('explains setup when the Anam LLM id is missing', () => {
    expect(() => new PersonaServer(REAL)).toThrow(/setup/);
  });

  it.each([
    'brainKeepaliveSeconds',
    'heartbeatTimeoutSeconds',
    'preflightTimeoutSeconds',
    'maxConcurrentSessions',
    'maxSwitchesPerSession',
    'maxSessionsPerUser',
  ])('rejects %s of zero', (name) => {
    const adapters = { anam: new Provider('anam'), tavus: new Provider('tavus') };
    expect(() => new PersonaServer({ ...DEPLOYMENT, adapters, [name]: 0 })).toThrow(name);
  });

  it('builds the real adapters and warns in dev mode', () => {
    const logger = new Logs();
    const server = new PersonaServer({ ...REAL, anamLlmId: 'llm', devMode: true, logger });
    expect(server.calls.core.adapter('anam')).toBeInstanceOf(AnamAdapter);
    expect(server.calls.core.adapter('tavus')).toBeInstanceOf(TavusAdapter);
    expect(logger.has('dev_mode.enabled')).toBe(true);
  });

  it('reads its settings from the environment', () => {
    const adapters = { anam: new Provider('anam'), tavus: new Provider('tavus') };
    const env = { PERSONA_PUBLIC_BASE_URL: 'https://host', PERSONA_BRAIN_SECRET: 'secret' };
    const server = PersonaServer.fromEnv({ personas: FIXTURES, brain: sayOk, adapters }, env);
    expect([...server.personas.keys()]).toEqual(['coach']);
  });

  it('requires the public URL and the brain secret in the environment', () => {
    expect(() => PersonaServer.fromEnv({ personas: FIXTURES, brain: sayOk }, {})).toThrow(
      /PERSONA_PUBLIC_BASE_URL/,
    );
  });

  it.each(['persona', 'persona/'])('rejects the prefix %j', (prefix) => {
    expect(() => new PersonaServer({ ...DEPLOYMENT, prefix })).toThrow(/prefix/);
  });
});

describe('session routes', () => {
  it('gives the brain the whole history after a failover', async () => {
    const { seen, brain } = recordingBrain('Hello', ' world');
    const h = await build({ brain });
    const call = await h.call();
    await call.ask('first');
    await call.failover('anam');
    await call.ask('second');
    expect(seen.at(-1)?.provider).toBe('tavus');
    expect(seen.at(-1)?.messages).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'Hello world' },
      { role: 'user', content: 'second' },
    ]);
  });

  it('refuses a failover from a provider that is not on the call', async () => {
    const call = await (await build()).call();
    expect((await call.failover('tavus', 'wrong')).status).toBe(409);
  });

  it('answers 502 when the next provider does not start', async () => {
    const h = await build();
    h.tavus.startError = new Error('provider failed');
    expect((await (await h.call()).failover('anam')).status).toBe(502);
  });

  it('answers 404 for unknown sessions, paths and prefixes', async () => {
    const h = await build();
    const unknown = `ps_${'a'.repeat(26)}`;
    expect((await h.post('/sessions/missing/end')).status).toBe(404);
    expect((await h.send('GET', '/sessions/missing')).status).toBe(404);
    expect((await h.send('GET', '/sessions/%E0%A4%A')).status).toBe(404);
    expect(errorOf(await h.send('GET', `/sessions/${unknown}`, { token: 'x' }))).toBe(
      'session_not_found',
    );
    expect((await h.send('GET', '/nothing')).body).toEqual({ detail: 'Not Found' });
    const elsewhere = await h.server.fetch(new Request('http://test/personas/health'));
    expect(elsewhere.status).toBe(404);
  });

  it('answers 405 for a wrong method', async () => {
    const answer = await (await build()).send('GET', '/sessions');
    expect(answer.status).toBe(405);
    expect(answer.headers.get('allow')).toBe('POST');
  });

  it('shows the state of an active session', async () => {
    const call = await (await build()).call();
    const { status, body } = await call.get();
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: call.id, status: 'active', persona: 'coach' });
  });

  it('stores what the browser reports as untrusted', async () => {
    const call = await (await build()).call();
    const turns = [{ role: 'user', text: 'spoken', provider: 'anam' }];
    expect((await call.post('transcript', { turns })).status).toBe(200);
    expect((await call.session()).history.at(-1)?.source).toBe('client');
  });

  it('answers 401 when authorize refuses', async () => {
    const h = await build({ authorize: () => null });
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(401);
  });

  it('answers 500 without details when the store breaks', async () => {
    const h = await build();
    const call = await h.call();
    vi.spyOn(h.server.store, 'get').mockRejectedValueOnce(new Error('private'));
    const answer = await call.get();
    expect(answer.status).toBe(500);
    expect(answer.text).toBe('Internal Server Error');
    expect(h.logs.has('request.failed')).toBe(true);
  });

  it('refuses a signed webhook that is not an object', async () => {
    const h = await build();
    const signature = createHmac('sha256', CALLBACK_SECRET).update('[]').digest('hex');
    const answer = await h.send('POST', '/webhooks/tavus', {
      body: '[]',
      headers: { 'x-tavus-signature': signature },
    });
    expect(answer.status).toBe(400);
  });
});

describe('failures of a provider', () => {
  it('reports a failed stop as pending, and the sweeper finishes it', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.owned.set(ANAM_ID, call.id);
    await call.register();
    h.anam.stopFailures = 3;
    const ended = await call.post('end');
    expect(ended.body).toEqual({ ok: true, stop: 'pending' });
    expect(h.logs.all('provider.stop.failed')).toHaveLength(3);
    const session = await call.session();
    expect(session.needsCleanup).toBe(true);
    expect(session.attempts[0]).toMatchObject({ stopState: 'failed', endedAt: null });
    expect(h.anam.stopped).toEqual([]);
    await h.sweep();
    expect(h.anam.stopped).toEqual([ANAM_ID]);
    expect((await call.session()).needsCleanup).toBe(false);
    expect((await call.session()).attempts[0]?.stopState).toBe('confirmed');
  });

  it('logs a transcript that cannot be read', async () => {
    const h = await build();
    h.anam.transcript = new Error('transcript unavailable');
    const call = await h.call();
    h.anam.owned.set(ANAM_ID, call.id);
    await call.register();
    await call.post('end');
    await h.idle();
    expect(h.logs.has('provider.transcript.failed')).toBe(true);
  });

  it('leaves a known active call running', async () => {
    const h = await build({ order: ['tavus'] });
    const call = await h.call();
    h.tavus.listing = [
      { providerSessionId: 'c1', sessionId: call.id, attemptKey: null, createdAt: null },
    ];
    await h.sweep();
    expect(h.tavus.stopped).toEqual([]);
  });

  it('starts although the first listing fails', async () => {
    const h = await build({ isStarted: false });
    vi.spyOn(h.server.calls.sweeper, 'sweepProviders').mockRejectedValueOnce(new Error('down'));
    await h.server.start();
    expect(h.logs.has('sweeper.initial.failed')).toBe(true);
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(200);
    await h.server.stop();
  });

  it('goes on with the watchdog after a failed pass', async () => {
    const h = await build({ isStarted: false });
    h.server.setTimings({ sweepIntervalMs: 1 });
    const sweep = vi
      .spyOn(h.server.calls.sweeper, 'sweepSessions')
      .mockRejectedValueOnce(new Error('transient'));
    await h.server.start();
    await until(() => sweep.mock.calls.length >= 3);
    expect(h.logs.has('cost_safety.pass.failed')).toBe(true);
    await h.server.stop();
    const passes = sweep.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sweep.mock.calls.length).toBe(passes);
  });
});

describe('start and stop', () => {
  it('starts once and cannot start again after a stop', async () => {
    const h = await build();
    await h.server.start();
    expect(h.anam.listings).toBe(1);
    await h.server.stop();
    await h.server.stop();
    await expect(h.server.start()).rejects.toThrow(/stopped/);
    expect(errorOf(await h.post('/sessions', { persona: 'coach' }))).toBe('server_not_started');
  });

  it('can be started again after a model was not ready', async () => {
    const ready = vi.fn().mockRejectedValueOnce(new Error('npm install openai'));
    const model = { name: 'm', ready, stream: () => sayOk() as never };
    const h = await build({ isStarted: false, brains: { m: model }, personas: [coach()] });
    await expect(h.server.start()).rejects.toThrow(/npm install/);
    await h.server.start();
    await h.server.stop();
  });
});
