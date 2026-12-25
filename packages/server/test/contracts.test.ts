/** Every request and answer of the browser matches the schemas both servers and browsers share. */
import { Ajv2020 } from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import { SCHEMAS } from '../src/contracts';
import { ANAM_ID, build, transcriptEvent, webhook, type Answer } from './kit';
import { draft, live, OWN_VOICE, TAVUS_FIRST } from './live-kit';

const ajv = new Ajv2020({
  strict: false,
  allErrors: true,
  formats: { 'date-time': /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/ },
});
const validators = new Map(
  Object.entries(SCHEMAS).map(([name, schema]) => [name, ajv.compile(schema)]),
);

function check(name: string, data: unknown): void {
  const validate = validators.get(name);
  if (!validate) throw new Error(`No schema '${name}'`);
  expect(validate(data) ? [] : validate.errors, JSON.stringify(data)).toEqual([]);
}
/** An answer with this status that matches a schema. */
function answered(name: string, answer: Answer, status = 200): void {
  expect(answer.status, answer.text).toBe(status);
  check(name, answer.body);
}

it('the grants of both providers and of a failover', async () => {
  const h = await build();
  const call = await h.call({ input_mode: 'push_to_talk' });
  check('session-grant', call.grant);
  answered('session-grant', await call.failover('anam'));
  const { server } = await live();
  const persona = draft({ ...TAVUS_FIRST, tavus: OWN_VOICE, greeting: 'Hi', language: 'es' });
  check('session-grant', JSON.parse(JSON.stringify(await server.createSession(persona))));
});

it('the state of a call with everything in it', async () => {
  const h = await build({
    persona: { input: { mode: 'push_to_talk' }, idle: true, endingSoonSeconds: 60 },
  });
  const call = await h.call({ metadata: { a: [1] } });
  h.anam.owned.set(ANAM_ID, call.id);
  await call.register();
  const commit = { action: 'commit', turn_id: 't1', text_sha256: 'a'.repeat(64) };
  check('turn-request', commit);
  answered('turn-response', await call.post('turn', commit));
  const hold = { action: 'hold', turn_id: 't2', seq: 5 };
  check('turn-request', hold);
  answered('turn-response', await call.post('turn', hold));
  await call.commit('Hi', 't3');
  await call.ask('Hi');
  await call.failover('anam');
  await webhook(h, transcriptEvent([['user', 'Hi']]));
  const say = { id: 'a1', text: 'Say it' };
  check('say-request', say);
  expect((await call.post('say', say)).status).toBe(200);
  const state = await call.get();
  answered('session-get', state);
  for (const turn of state.body.history as unknown[]) check('transcript-turn', turn);
  expect((state.body.history as unknown[]).length).toBeGreaterThan(1);
  await call.post('end');
  answered('session-get', await call.get());
});

it('heartbeats, also with a line to say and near the end', async () => {
  const h = await build({ persona: { endingSoonSeconds: 60, idle: { afterSeconds: 30 } } });
  const call = await h.call();
  answered('heartbeat-response', await call.beat());
  const said = async (quiet: number): Promise<unknown> => {
    const beat = { quiet_seconds: quiet, can_rejoin: true, live_attempt: 1, speaking: false };
    check('heartbeat-request', beat);
    const answer = await call.beat(beat);
    answered('heartbeat-response', answer);
    return answer.body;
  };
  await said(0);
  await h.server.say(call.id, 'Welcome back');
  expect(await said(0)).toMatchObject({ say: [{ text: 'Welcome back' }] });
  h.clock.advance(25);
  await said(25);
  h.clock.advance(10);
  expect(await said(35)).toMatchObject({ idle: {} });
});

describe('errors', () => {
  it('have the code in one of two forms', async () => {
    const h = await build({ maxConcurrentSessions: 1 });
    const call = await h.call();
    const answers = [
      await h.post('/sessions', { persona: 'coach' }),
      await h.post('/sessions', { persona: 'unknown' }),
      await h.post('/sessions', {}),
      await h.post(`/sessions/${call.id}/heartbeat`, {}, 'wrong'),
      await call.failover('tavus'),
      await call.post('turn', { action: 'other' }),
      await call.register(),
    ];
    for (const answer of answers) {
      expect(answer.status).toBeGreaterThanOrEqual(400);
      check('error-body', answer.body);
    }
  });
});
