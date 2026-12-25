/** Counterpart of `test_review3.py`: unclear stops, limited cleanup, admission and a third provider. */
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Persona, ProviderName } from '../src/index';
import { voiceParityIssues } from '../src/config';
import { findAllMarkers, placeholder } from '../src/marker';
import { newSession } from '../src/models';
import { AnamAdapter } from '../src/providers/anam';
import { StopUnconfirmedError } from '../src/providers/base';
import { TavusAdapter } from '../src/providers/tavus';
import { verifySignature } from '../src/webhooks';
import {
  ANAM_ID,
  build,
  coach,
  connectError,
  Gate,
  MockHttp,
  never,
  pause,
  Provider,
  recordingBrain,
  spoken,
  transcriptEvent,
  until,
  webhook,
  type Call,
  type Data,
  type Harness,
} from './kit';

const SID = `ps_${'a'.repeat(26)}`;
const SESSION = `https://api.anam.ai/v1/sessions/${ANAM_ID}`;
const TAVUS: { order: ('anam' | 'tavus')[] } = { order: ['tavus'] };

describe('stopping an Anam call', () => {
  const anam = (http: MockHttp): { stop: () => Promise<void>; waits: number[] } => {
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => void waits.push(ms);
    const adapter = new AnamAdapter({ apiKey: 'key', fetch: http.fetch, sleep });
    return { stop: () => adapter.stop(ANAM_ID), waits };
  };
  const stopRoute = (...replies: Parameters<MockHttp['on']>[2][]): MockHttp =>
    new MockHttp().on('POST', `${SESSION}/stop`, replies as never);

  it('is confirmed by 200', async () => {
    const http = stopRoute({ json: {} });
    await anam(http).stop();
    expect(http.calls).toHaveLength(1);
  });

  it('is confirmed after 404 only by an end time', async () => {
    const http = stopRoute({ status: 404 });
    http.on('GET', SESSION, { json: { endTime: '2026-12-19T12:00:00Z' } });
    await anam(http).stop();
    for (const reply of [
      { json: { endTime: null } },
      { json: {} },
      { json: [] },
      { status: 404 },
      { text: 'no json' },
      connectError(),
    ]) {
      http.on('GET', SESSION, reply);
      await expect(anam(http).stop()).rejects.toBeInstanceOf(StopUnconfirmedError);
    }
  });

  it.each([
    [[{ status: 503, headers: { 'retry-after': '2' } }, {}], [2000]],
    [[{ status: 503, headers: { 'retry-after': 'soon' } }, {}], [1000]],
    [[{ status: 503 }, {}], [1000]],
    [
      [{ status: 502 }, { status: 502 }, {}],
      [500, 1000],
    ],
  ])('is tried again after a pause (%#)', async (replies, waits) => {
    const stopping = anam(stopRoute(...replies));
    await stopping.stop();
    expect(stopping.waits).toEqual(waits);
  });

  it('does not wait beyond its limit', async () => {
    const stopping = anam(stopRoute({ status: 503, headers: { 'retry-after': '60' } }));
    await expect(stopping.stop()).rejects.toMatchObject({ status: 503 });
    expect(stopping.waits).toEqual([]);
  });

  it('gives up after four times 502', async () => {
    const stopping = anam(stopRoute({ status: 502 }));
    await expect(stopping.stop()).rejects.toMatchObject({ status: 502 });
    expect(stopping.waits).toEqual([500, 1000, 2000]);
  });
});

describe('a stop that stays unclear', () => {
  it('keeps the call tracked and counted, and is tried again', async () => {
    const h = await build({ ...TAVUS, maxConcurrentSessions: 1 });
    h.server.setTimings({ stopRetryMs: [0] });
    h.tavus.stopFailures = 1;
    h.tavus.stopError = new StopUnconfirmedError('still active');
    const call = await h.call();
    expect((await call.post('end')).body.stop).toBe('pending');
    expect((await call.session()).attempts[0]?.stopState).toBe('failed');
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(429);
    await h.sweep();
    expect(h.tavus.stopped).toEqual(['c1']);
    expect((await call.session()).attempts[0]?.stopState).toBe('confirmed');
  });

  it('is given up when the provider must have ended the call', async () => {
    const h = await build(TAVUS);
    h.tavus.stopErrors.set('c1', new StopUnconfirmedError('still active'));
    const call = await h.call();
    await call.post('end');
    h.clock.advance(600);
    await h.sweep();
    expect((await call.session()).attempts[0]?.stopState).toBe('failed');
    h.clock.advance(900 + 120 + 61);
    await h.sweep();
    expect((await call.session()).attempts[0]?.stopState).toBe('abandoned');
    expect((await call.session()).needsCleanup).toBe(false);
    expect(h.logs.has('provider.stop.expired')).toBe(true);
  });
});

describe('callbacks of the application', () => {
  it('that throw never cost a grant or a provider', async () => {
    const h = await build({
      onSessionEvent: () => {
        throw new Error('app bug');
      },
    });
    const call = await h.call();
    expect((await call.failover('anam', 'manual')).body.provider).toBe('tavus');
    await h.idle();
    expect(h.logs.all('hook.failed')).toHaveLength(2);
    expect(await call.session()).toMatchObject({ status: 'active', provider: 'tavus' });
    expect(h.tavus.stopped).toEqual([]);
  });

  it('that hang never hold up a grant or a stop', async () => {
    const stops: string[][] = [];
    const h = await build({
      ...TAVUS,
      onSessionEvent: (_, { name }) => {
        if (name !== 'ended') return;
        stops.push([...h.tavus.stopped]);
        return never;
      },
    });
    await h.call();
    h.clock.advance(31);
    await h.server.calls.sweeper.sweepSessions();
    expect(h.tavus.stopped).toEqual(['c1']);
    await until(() => stops.length);
    expect(stops).toEqual([['c1']]); // the provider is stopped before the application hears it
  });
});

describe('cleaning up several calls', () => {
  /** Calls whose browsers are all gone, at a provider that hangs for some. */
  async function lost(
    count: number,
    hanging?: string[],
  ): Promise<{ h: Harness; gate: Gate; peak: () => number }> {
    const h = await build({ ...TAVUS, maxConcurrentSessions: count });
    const gate = new Gate();
    let [open, peak] = [0, 0];
    const stop = h.tavus.stop.bind(h.tavus);
    vi.spyOn(h.tavus, 'stop').mockImplementation(async (id) => {
      open += 1;
      peak = Math.max(peak, open);
      if (!hanging || hanging.includes(id)) await gate.opened;
      open -= 1;
      await stop(id);
    });
    for (let i = 0; i < count; i += 1) await h.call();
    h.clock.advance(31);
    return { h, gate, peak: () => peak };
  }

  it('is not held up by one that hangs', async () => {
    const { h, gate } = await lost(2, ['c1']);
    const sweeping = h.server.calls.sweeper.sweepSessions();
    await until(() => h.tavus.stopped.length);
    expect(h.tavus.stopped).toEqual(['c2']);
    gate.open();
    await sweeping;
    expect(h.tavus.stopped).toEqual(['c2', 'c1']);
  });

  it('has a time limit for each', async () => {
    const { h, gate } = await lost(1);
    h.server.setTimings({ cleanupDeadlineMs: 20 });
    await h.server.calls.sweeper.sweepSessions();
    expect(await h.server.store.listActive()).toMatchObject([
      { needsCleanup: true, attempts: [{ stopState: 'failed' }] },
    ]);
    expect(h.logs.first('provider.stop.failed').fields.error_class).toBe('TimeoutError');
    gate.open();
  });

  it('stops eight at a time', async () => {
    const { h, gate, peak } = await lost(12);
    const sweeping = h.server.calls.sweeper.sweepSessions();
    await until(() => peak() === 8);
    await pause(10);
    expect(peak()).toBe(8);
    gate.open();
    await sweeping;
    expect([peak(), h.tavus.stopped.length]).toEqual([8, 12]);
  });
});

describe('voice detection', () => {
  const persona = coach({ providers: { anam: { voiceDetection: null } } });
  const optionsFor = (inputMode: 'hands_free' | 'push_to_talk', p: Persona): unknown => {
    const session = newSession({ id: SID, persona: p, provider: 'anam', inputMode });
    const body = new AnamAdapter({ apiKey: 'k', llmId: 'l' }).tokenBody(session, p);
    return (body.personaConfig as Data).voiceDetectionOptions;
  };

  it('starts in the input mode of the call', () => {
    expect(optionsFor('push_to_talk', persona)).toEqual({
      endOfSpeechSensitivity: 0.7,
      silenceBeforeAutoEndTurnSeconds: 0.8,
      silenceBeforeSkipTurnSeconds: 0,
      silenceBeforeSessionEndSeconds: 180,
    });
    expect(optionsFor('hands_free', persona)).toEqual({
      silenceBeforeAutoEndTurnSeconds: 5,
      silenceBeforeSkipTurnSeconds: 15,
      silenceBeforeSessionEndSeconds: 180,
    });
  });

  it('uses the own values, except the turn limit in push to talk', () => {
    const own = coach({
      providers: {
        anam: {
          voiceDetection: {
            endOfSpeechSensitivity: null,
            silenceBeforeAutoEndTurnSeconds: 2,
            silenceBeforeSkipTurnSeconds: 30,
          },
        },
      },
    });
    expect(optionsFor('push_to_talk', own)).toMatchObject({
      silenceBeforeAutoEndTurnSeconds: 2,
      silenceBeforeSkipTurnSeconds: 0,
    });
    expect(optionsFor('hands_free', own)).toMatchObject({
      silenceBeforeAutoEndTurnSeconds: 2,
      silenceBeforeSkipTurnSeconds: 30,
    });
  });

  it.each([-1, 901])('refuses a turn limit of %i seconds', (value) => {
    const voiceDetection = { silenceBeforeSkipTurnSeconds: value };
    expect(() => coach({ providers: { anam: { voiceDetection } } })).toThrow(/equal to/);
  });
});

it('keeps recordings only when asked to', () => {
  const persona = coach({
    providers: { anam: { dataRetention: { recording: true, transcripts: false } } },
  });
  const session = newSession({ id: SID, persona, provider: 'anam' });
  expect(new AnamAdapter({ apiKey: 'k' }).tokenBody(session, persona).sessionOptions).toEqual({
    dataRetention: { recording: true, transcripts: false },
  });
});

describe('the greeting', () => {
  const greetingOf = (grant: Data): unknown => (grant.client_config as Data).greeting;

  it('is spoken by the first attempt only', async () => {
    const h = await build();
    const call = await h.call();
    const there = await call.failover('anam', 'manual');
    const back = await call.failover('tavus', 'manual');
    expect([call.grant, there.body, back.body].map(greetingOf)).toEqual([true, false, false]);
    const spokenBy = (provider: Provider): unknown[] =>
      provider.startedPersonas.map(({ greeting }) => greeting);
    expect([spokenBy(h.anam), spokenBy(h.tavus)]).toEqual([['Hello.', null], [null]]);
  });

  it('is spoken by the fallback when the first provider never started', async () => {
    const h = await build();
    h.anam.startErrors.push(new Error('429'));
    const { grant } = await h.call();
    expect([grant.provider, greetingOf(grant)]).toEqual(['tavus', true]);
    expect(h.tavus.startedPersonas[0]?.greeting).toBe('Hello.');
  });
});

describe('who may ask for a reply', () => {
  const ask = async (h: Harness, call: Call, ...keys: (string | null)[]): Promise<string> => {
    const system = keys.map((key) => ({ role: 'system', content: placeholder(call.id, key) }));
    const messages = [...system, { role: 'user', content: 'Hi' }];
    const answer = await h.brain({ stream: true, messages });
    expect(answer.status).toBe(200);
    return spoken(answer);
  };

  it('is the live attempt only', async () => {
    const { seen, brain } = recordingBrain('ok');
    const h = await build({ brain });
    const call = await h.call();
    await call.failover('anam');
    const [old, live] = (await call.session()).attempts.map(({ key }) => key);
    expect(await ask(h, call, old ?? null)).toBe('');
    expect(h.logs.has('brain.rejected_stale')).toBe(true);
    expect(await ask(h, call, null)).toBe('');
    expect(await call.history()).toEqual([]);
    expect(await ask(h, call, live ?? null)).toBe('ok');
    expect(seen.map(({ provider }) => provider)).toEqual(['tavus']);
  });

  it('is nobody with two different markers', async () => {
    const { seen, brain } = recordingBrain('ok');
    const h = await build({ brain });
    const [call, other] = [await h.call(), await h.call()];
    const key = (await call.session()).attempts[0]?.key ?? null;
    expect(await ask(h, call, '0'.repeat(12), key)).toBe('');
    expect(await ask(h, call, key, key)).toBe('ok'); // the same one twice is fine
    const mixed = await h.brain({
      messages: [
        { role: 'system', content: placeholder(call.id, key) + placeholder(other.id, null) },
        { role: 'user', content: 'Hi' },
      ],
    });
    expect(mixed.body.choices).toMatchObject([{ message: { content: '' } }]);
    expect(h.logs.all('brain.rejected_ambiguous').map(({ fields }) => fields.session_id)).toEqual([
      call.id,
      null,
    ]);
    expect(seen).toHaveLength(1);
  });

  it('does not include an old attempt that would use up a commit', async () => {
    const h = await build({ persona: { input: { mode: 'push_to_talk' } } });
    const call = await h.call();
    const old = (await call.session()).attempts[0]?.key ?? null;
    await call.failover('anam');
    await call.commit('Hi');
    expect(await ask(h, call, old)).toBe('');
    expect((await call.session()).pttCommits.map(({ turnId }) => turnId)).toEqual(['t1']);
  });

  it('is not the provider when it hosts the brain itself', async () => {
    const h = await build({
      order: ['anam'],
      persona: { providers: { anam: { brain: 'provider', llmId: 'l' } } },
    });
    const call = await h.call();
    const answer = await call.ask('Hi');
    expect([answer.status, answer.body]).toEqual([403, { error: 'provider_brain' }]);
  });
});

it('finds every marker in order', () => {
  const text = `${placeholder(SID, 'a'.repeat(12))} ${placeholder(SID)}`;
  expect(findAllMarkers(text)).toEqual([
    [SID, 'a'.repeat(12)],
    [SID, null],
  ]);
});

it('keeps the times of a Tavus transcript, but not for the brain', async () => {
  const { seen, brain } = recordingBrain('ok');
  const h = await build({ ...TAVUS, brain });
  const call = await h.call();
  const meta = {
    timestamp: 1766145600.5,
    seconds_from_start: 3.25,
    duration: 1,
    inference_id: 'i',
  };
  const event = transcriptEvent([]);
  event.properties = { transcript: [{ role: 'assistant', content: 'Hi there', ...meta }] };
  await webhook(h, event);
  await call.ask('next');
  const { body } = await call.get();
  expect((body.history as Data[])[0]).toMatchObject({ source: 'provider', provider_meta: meta });
  expect(seen[0]?.messages).toEqual([{ role: 'user', content: 'next' }]);
});

describe('voices of both providers', () => {
  const levels = (anam: Data | null, tavus: Data = {}, order = ['anam', 'tavus']): string[] =>
    voiceParityIssues(
      coach({
        failover: { order },
        providers: {
          anam: { voiceSource: anam },
          tavus: { tts: { externalVoiceId: 'x', model: null, ...tavus } },
        },
      }),
    ).map(({ level }) => level);

  it('are compared as far as possible', () => {
    expect(levels({ vendor: 'fish', voiceId: 'x' })).toEqual(['error']);
    expect(levels({ vendor: 'cartesia', voiceId: 'y' })).toEqual(['warning']);
    expect(levels({ vendor: 'cartesia', voiceId: 'x', model: 'a' }, { model: 'b' })).toEqual([
      'warning',
    ]);
    expect(levels(null)).toEqual(['warning']);
    expect(levels({ provider: 'cartesia', voiceId: 'x' })).toEqual([]);
    expect(levels(null, {}, ['anam'])).toEqual([]);
    const noTts = coach({
      providers: {
        anam: { voiceSource: { vendor: 'cartesia', voiceId: 'x' } },
        tavus: { tts: null },
      },
    });
    expect(voiceParityIssues(noTts)).toHaveLength(1);
  });

  it('are checked for a known vendor and a proper key name', () => {
    const voiceSource = { vendor: 'acme', voiceId: 'x' };
    expect(() => coach({ providers: { anam: { voiceSource } } })).toThrow(/elevenlabs/);
    expect(() => coach({ providers: { tavus: { tts: { apiKeyEnv: 'not a name' } } } })).toThrow(
      /pattern/,
    );
  });

  it('need their private key on this server', () => {
    const persona = coach({ providers: { tavus: { tts: { apiKeyEnv: 'K' } } } });
    const config = persona.providers.tavus;
    const body = (env: Record<string, string>): unknown =>
      config && new TavusAdapter({ apiKey: 'k', env }).palBody(config, 'x').layers.tts;
    expect(() => body({})).toThrow(/K is not set/);
    expect(body({ K: 'voice-secret' })).toMatchObject({ api_key: 'voice-secret' });
  });
});

describe('a third provider', () => {
  const three = async (): Promise<Harness & { synth: Provider }> => {
    const [anam, tavus] = [new Provider('anam'), new Provider('tavus')];
    const synth = new Provider('synth' as ProviderName);
    const persona = { ...coach(), failover: { order: ['anam', 'tavus', 'synth'] } };
    const h = await build({
      personas: [persona as unknown as Persona],
      maxConcurrentSessions: 9,
      adapters: { anam, tavus, synth } as Record<ProviderName, Provider>,
    });
    return Object.assign(h, { anam, tavus, synth });
  };

  it('is used when the first two do not start', async () => {
    const h = await three();
    h.anam.startError = h.tavus.startError = new Error('down');
    vi.spyOn(h.synth, 'start').mockResolvedValue({ type: 'anam', session_token: 'synth' });
    expect((await h.call()).grant).toMatchObject({ provider: 'synth', remaining: [] });
  });

  it('is reached step by step or directly', async () => {
    const h = await three();
    const call = await h.call();
    expect(call.grant.remaining).toEqual(['tavus', 'synth']);
    const second = await call.failover('anam');
    expect(second.body).toMatchObject({ provider: 'tavus', remaining: ['synth'] });
    const third = await call.failover('tavus');
    expect(third.body).toMatchObject({ provider: 'synth', remaining: [] });
    expect(h.tavus.stopped).toEqual(['c1']);
    const direct = await (await h.call()).failover('anam', 'manual', { target: 'synth' });
    expect(direct.body.provider).toBe('synth');
  });
});

describe('secrets and signatures', () => {
  it.each(['é'.repeat(129), 'x'.repeat(257)])(
    'refuse a callback secret above 256 bytes (%#)',
    async (secret) => {
      await expect(build({ tavusCallbackSecret: secret })).rejects.toThrow(/256/);
    },
  );

  it('accept a callback secret of exactly 256 bytes', async () => {
    await build({ tavusCallbackSecret: 'é'.repeat(128) });
  });

  const body = Buffer.from('{}');
  it.each(['zz'.repeat(32), 'ab'.repeat(31), 'é'.repeat(64), `${'AB'.repeat(32)} `, '', null])(
    'refuse the signature %j without throwing',
    (signature) => {
      expect(verifySignature(body, signature, 'secret')).toBe(false);
    },
  );

  it('accept upper-case hex', () => {
    const digest = createHmac('sha256', 'secret').update(body).digest('hex');
    expect(verifySignature(body, digest.toUpperCase(), 'secret')).toBe(true);
  });
});

describe('times in the logs', () => {
  it('follow a push-to-talk turn from the commit to the reply', async () => {
    const { brain } = recordingBrain('', 'ok');
    const h = await build({ brain, persona: { input: { mode: 'push_to_talk' } } });
    const call = await h.call();
    await call.commit('Hi');
    h.clock.advance(1);
    await call.ask('Hi');
    const committed = h.logs.first('ptt.committed').fields.turn_id;
    expect(committed).toMatch(/^[0-9a-f]{64}$/);
    expect(h.logs.first('brain.admitted').fields).toMatchObject({
      turn_id: committed,
      commit_to_brain_ms: 1000,
    });
    const { fields } = h.logs.first('brain.completed');
    expect(fields.first_token_ms).toBeGreaterThanOrEqual(0);
    expect(fields.total_ms).toBeGreaterThanOrEqual(Number(fields.first_token_ms));
  });

  it('do not take an empty piece for the first text', async () => {
    const { brain } = recordingBrain('');
    const h = await build({ brain });
    await (await h.call()).ask('Hi');
    expect(h.logs.first('brain.completed').fields.first_token_ms).toBeNull();
  });
});
