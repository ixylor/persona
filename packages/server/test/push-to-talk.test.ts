/** Counterpart of `test_push_to_talk.py`, with the canonical text shared with the browser. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalTurnText } from '../src/marker';
import { pttTextHash } from '../src/brain';
import { build, Gate, spoken, until, type Answer, type Call, type Data, type Harness } from './kit';

interface Talk extends Harness {
  /** What the brain was asked, by reply. */
  asked: string[];
}

async function talk(mode = 'push_to_talk', gate?: Gate): Promise<{ h: Talk; call: Call }> {
  const asked: string[] = [];
  const h = await build({
    order: ['tavus'],
    persona: { input: { mode } },
    async *brain(ctx) {
      asked.push(ctx.messages.at(-1)?.content ?? '');
      await gate?.opened;
      yield 'Sure';
      yield ' thing';
    },
  });
  return { h: Object.assign(h, { asked }), call: await h.call() };
}

const sha = (text: string): string =>
  createHash('sha256').update(text.split(/\s+/).filter(Boolean).join(' ')).digest('hex');
const commit = (call: Call, text: string, turnId = 't1'): Promise<Answer> =>
  call.post('turn', { action: 'commit', turn_id: turnId, text_sha256: sha(text) });
const setMode = (call: Call, mode: string): Promise<Answer> =>
  call.post('turn', { action: 'mode', mode });
const pairs = async (call: Call): Promise<string[][]> =>
  (await call.history()).map(({ role, text }) => [role, text]);

describe('the input mode', () => {
  it.each(['hands_free', 'push_to_talk'])('starts as the persona says: %s', async (mode) => {
    const { call } = await talk(mode);
    expect((await call.session()).inputMode).toBe(mode);
    expect((call.grant.client_config as Data).input_mode).toBe(mode);
  });

  it('can be chosen for a call', async () => {
    const { h } = await talk('hands_free');
    const call = await h.call({ input_mode: 'push_to_talk' });
    expect((await call.session()).inputMode).toBe('push_to_talk');
  });

  it('answers every request when hands-free', async () => {
    const { h, call } = await talk('hands_free');
    expect([await call.ask('one'), await call.ask('two')].map(spoken)).toEqual([
      'Sure thing',
      'Sure thing',
    ]);
    expect(h.asked).toEqual(['one', 'two']);
  });

  it('keeps the avatar silent after a switch to push to talk', async () => {
    const { h, call } = await talk('hands_free');
    expect((await setMode(call, 'push_to_talk')).body).toEqual({ ok: true, mode: 'push_to_talk' });
    expect(spoken(await call.ask('hey'))).toBe('');
    expect(h.asked).toEqual([]);
  });

  it('forgets commits after a switch to hands-free', async () => {
    const { h, call } = await talk();
    await commit(call, 'hello');
    await setMode(call, 'hands_free');
    expect((await call.session()).pttCommits).toEqual([]);
    await setMode(call, 'push_to_talk');
    expect(spoken(await call.ask('hello'))).toBe('');
    expect(h.asked).toEqual([]);
  });
});

describe('a request nobody committed', () => {
  it('gets silence and leaves no trace', async () => {
    const { h, call } = await talk();
    const answer = await call.ask('so I was');
    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const frames = answer.text.trim().split('\n\n');
    expect(JSON.parse(frames[0]?.slice(6) ?? '')).toMatchObject({
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
    });
    expect(JSON.parse(frames[1]?.slice(6) ?? '')).toMatchObject({
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    expect(frames[2]).toBe('data: [DONE]');
    await h.idle();
    expect([h.asked, h.turns, await pairs(call)]).toEqual([[], [], []]);
    expect(h.logs.first('ptt.suppressed')).toMatchObject({
      level: 'info',
      fields: { session_id: call.id },
    });
    expect(h.logs.text).not.toContain('so I was');
  });

  it('gets silence also without streaming', async () => {
    const { h, call } = await talk();
    const { body } = await call.ask('um', { stream: false });
    expect(body).toMatchObject({ object: 'chat.completion', model: 'm' });
    expect(body.id).toMatch(/^chatcmpl-/);
    expect(body.choices).toEqual([
      { index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' },
    ]);
    expect(h.asked).toEqual([]);
  });

  it('gets silence however often it comes', async () => {
    const { h, call } = await talk();
    const answers = await Promise.all([1, 2, 3].map(() => call.ask('wait')));
    expect(answers.map(spoken)).toEqual(['', '', '']);
    expect([h.asked, await pairs(call)]).toEqual([[], []]);
  });

  it('does not count as a first try of the commit that follows', async () => {
    const { h, call } = await talk();
    await call.ask('hello');
    await commit(call, 'hello');
    expect(spoken(await call.ask('hello'))).toBe('Sure thing');
    expect(h.asked).toEqual(['hello']);
    expect(await pairs(call)).toEqual([
      ['user', 'hello'],
      ['assistant', 'Sure thing'],
    ]);
  });
});

describe('a committed turn', () => {
  it('gets one reply and is stored once', async () => {
    const { h, call } = await talk();
    const text = 'so I was  thinking\nabout dinner';
    await call.ask('so I was');
    expect((await commit(call, text)).body).toEqual({ ok: true, mode: 'push_to_talk' });
    expect(spoken(await call.ask(text))).toBe('Sure thing');
    expect(h.asked).toEqual([text]);
    await h.idle();
    const expected = [
      ['user', text],
      ['assistant', 'Sure thing'],
    ];
    expect(await pairs(call)).toEqual(expected);
    expect(h.turns.map((turn) => [turn.role, turn.text])).toEqual(expected);
    expect(h.logs.first('brain.admitted').fields.commit_to_brain_ms).toBe(0);
    expect(h.logs.text).not.toContain('"t1"');
  });

  it('is found whatever the whitespace and perception tags', async () => {
    const { call } = await talk();
    await commit(call, 'hello there');
    const heard = '<user_emotion>calm</user_emotion>  hello\n there ';
    expect(spoken(await call.ask(heard))).toBe('Sure thing');
  });

  it('may be answered without streaming', async () => {
    const { call } = await talk();
    await commit(call, 'hi');
    expect((await call.ask('hi', { stream: false })).body.choices).toMatchObject([
      { message: { content: 'Sure thing' } },
    ]);
  });

  it('admits one request only', async () => {
    const { h, call } = await talk();
    await commit(call, 'hello');
    expect([await call.ask('hello'), await call.ask('hello')].map(spoken)).toEqual([
      'Sure thing',
      '',
    ]);
    expect(h.asked).toHaveLength(1);
  });

  it('is worth nothing after 30 seconds', async () => {
    const { h, call } = await talk();
    await commit(call, 'hello');
    h.clock.advance(29);
    expect(spoken(await call.ask('hello'))).toBe('Sure thing');
    await commit(call, 'again', 't2');
    h.clock.advance(30);
    expect(spoken(await call.ask('again'))).toBe('');
    expect(h.asked).toEqual(['hello']);
  });

  it('is not followed by its own last piece', async () => {
    const { h, call } = await talk();
    await commit(call, 'book a table for two');
    await call.ask('book a table for two');
    expect(spoken(await call.ask('for two'))).toBe('');
    expect(h.asked).toHaveLength(1);
  });

  it('is replaced when the browser commits it again', async () => {
    const { h, call } = await talk();
    await commit(call, 'first draft');
    await commit(call, 'final text');
    expect([await call.ask('first draft'), await call.ask('final text')].map(spoken)).toEqual([
      '',
      'Sure thing',
    ]);
    expect(h.asked).toEqual(['final text']);
  });

  it('is forgotten when eight newer ones wait', async () => {
    const { call } = await talk();
    for (let i = 0; i < 9; i += 1) await commit(call, `turn ${i}`, `t${i}`);
    expect((await call.session()).pttCommits).toHaveLength(8);
    expect(spoken(await call.ask('turn 0'))).toBe('');
    expect(spoken(await call.ask('turn 8'))).toBe('Sure thing');
    // Older turns nobody asked about are over.
    expect(spoken(await call.ask('turn 7'))).toBe('');
  });

  it('can be taken back', async () => {
    const { h, call } = await talk();
    await commit(call, 'hello');
    const answer = await call.post('turn', { action: 'cancel', turn_id: 't1' });
    expect(answer.body).toEqual({ ok: true, mode: 'push_to_talk' });
    expect(spoken(await call.ask('hello'))).toBe('');
    expect(h.asked).toEqual([]);
  });

  it('is shared by a repeated request while it is answered', async () => {
    const gate = new Gate();
    const { h, call } = await talk('push_to_talk', gate);
    await commit(call, 'hello');
    const first = call.ask('hello');
    await until(() => h.asked.length);
    const second = call.ask('hello');
    await until(() => h.logs.has('brain.turn.retry_joined'));
    gate.open();
    expect((await Promise.all([first, second])).map(spoken)).toEqual(['Sure thing', 'Sure thing']);
    expect(h.asked).toEqual(['hello']);
  });

  it('is not needed in hands-free mode', async () => {
    const { h, call } = await talk('hands_free');
    expect((await commit(call, 'hello')).body).toEqual({ ok: true, mode: 'hands_free' });
    await call.ask('other');
    expect(h.asked).toEqual(['other']);
    expect((await call.session()).pttCommits).toEqual([]);
  });
});

it('never joins a hands-free reply after the switch to push to talk', async () => {
  const gate = new Gate();
  const { h, call } = await talk('hands_free', gate);
  const first = call.ask('hello');
  await until(() => h.asked.length);
  await setMode(call, 'push_to_talk');
  expect(spoken(await call.ask('hello'))).toBe('');
  gate.open();
  await first;
  expect(h.asked).toHaveLength(1);
});

describe('the turn route', () => {
  it.each([null, 'wrong-token-value'])('refuses the token %j', async (token) => {
    const { h, call } = await talk();
    const body = { action: 'mode', mode: 'hands_free' };
    expect((await h.post(`/sessions/${call.id}/turn`, body, token)).status).toBe(401);
    expect((await call.session()).inputMode).toBe('push_to_talk');
  });

  it('answers 404 for a malformed id and 410 after the end', async () => {
    const { h, call } = await talk();
    const body = { action: 'mode', mode: 'hands_free' };
    expect((await h.post('/sessions/nope/turn', body, call.token)).status).toBe(404);
    await call.post('end');
    const late = await commit(call, 'hello');
    expect([late.status, late.body]).toEqual([410, { detail: { error: 'session_ended' } }]);
    expect((await call.session()).pttCommits).toEqual([]);
  });

  const hash = 'a'.repeat(64);
  it.each<[unknown, string]>([
    [{}, 'body'],
    [[], 'body'],
    [{ action: 'listen' }, 'body'],
    [{ action: 'toString' }, 'body'],
    [{ action: 'mode', mode: 'walkie' }, 'body.mode.mode'],
    [{ action: 'mode' }, 'body.mode.mode'],
    [{ action: 'mode', mode: 'hands_free', extra: 1 }, 'body.mode.extra'],
    [{ action: 'commit', turn_id: 't1' }, 'body.commit.text_sha256'],
    [{ action: 'commit', turn_id: 't1', text_sha256: 'A'.repeat(64) }, 'body.commit.text_sha256'],
    [{ action: 'commit', turn_id: 't1', text_sha256: 'a'.repeat(63) }, 'body.commit.text_sha256'],
    [{ action: 'commit', turn_id: '', text_sha256: hash }, 'body.commit.turn_id'],
    [{ action: 'commit', turn_id: 'x'.repeat(65), text_sha256: hash }, 'body.commit.turn_id'],
    [{ action: 'commit', turn_id: 'bad id!', text_sha256: hash }, 'body.commit.turn_id'],
    [{ action: 'commit', turnId: 't1', text_sha256: hash }, 'body.commit.turn_id'],
    [{ action: 'commit', turn_id: 't1', text_sha256: hash, text: 'leak' }, 'body.commit.text'],
    [{ action: 'hold', turn_id: 't1', seq: -1 }, 'body.hold.seq'],
    [{ action: 'cancel' }, 'body.cancel.turn_id'],
  ])('refuses %j and names %s', async (body, field) => {
    const { call } = await talk();
    const answer = await call.post('turn', body);
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({
      detail: { error: 'invalid_request', message: 'The request is invalid.', field },
    });
    expect((await call.session()).inputMode).toBe('push_to_talk');
  });
});

describe('canonical text', () => {
  interface Fixture {
    canonical: string;
    text: string;
    sha256: string;
  }
  const file = new URL('../../../contracts/ptt-canonical.json', import.meta.url);
  const { cases } = JSON.parse(readFileSync(file, 'utf8')) as { cases: Fixture[] };

  it('is the same as in the browser', () => {
    expect(cases.length).toBeGreaterThan(5);
    for (const { text, canonical, sha256 } of cases) {
      expect(canonicalTurnText(text)).toBe(canonical);
      expect(pttTextHash(text)).toBe(sha256);
    }
  });
});
