/** Counterpart of `test_ownership.py` and `test_provider_edges.py`. */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { newSession, type Session } from '../src/models';
import { CLIENT_LABEL, ownedAnamMark, ownedTavusMark, parseTime } from '../src/ownership';
import type { Persona } from '../src/persona';
import { AnamAdapter } from '../src/providers/anam';
import { TavusAdapter } from '../src/providers/tavus';
import { coach, connectError, MockHttp, readError, type Data } from './kit';

const SID = `ps_${'a'.repeat(26)}`;
const OTHER = `ps_${'b'.repeat(26)}`;
const MARKED = `You are a voice avatar. Replies are generated externally. [[psdk:${SID}]]`;
const SESSIONS = 'https://api.anam.ai/v1/sessions';
const CONVERSATIONS = 'https://tavusapi.com/v2/conversations';

const tavusEntry = (changes: Data = {}): Data => ({
  conversation_id: 'c1',
  conversation_name: SID,
  conversational_context: MARKED,
  status: 'active',
  created_at: '2026-12-19T11:59:00.000000Z',
  ...changes,
});
const anamEntry = (changes: Data = {}): Data => ({
  id: 'a1',
  clientLabel: CLIENT_LABEL,
  personaConfig: { systemPrompt: MARKED },
  endTime: null,
  createdAt: '2026-12-19T11:59:00+00:00',
  ...changes,
});

const setUp = (): { http: MockHttp; anam: AnamAdapter; tavus: TavusAdapter; waits: number[] } => {
  const http = new MockHttp();
  const waits: number[] = [];
  const sleep = async (ms: number): Promise<void> => void waits.push(ms);
  return {
    http,
    waits,
    anam: new AnamAdapter({ apiKey: 'key', llmId: 'llm', fetch: http.fetch, sleep }),
    tavus: new TavusAdapter({ apiKey: 'k', publicBaseUrl: 'https://host', fetch: http.fetch }),
  };
};

const sessionOf = (persona: Persona, provider: 'anam' | 'tavus' = 'tavus'): Session =>
  newSession({ id: SID, persona, provider });

describe('marks of a call', () => {
  it('prove that it is ours when both agree', () => {
    expect(ownedTavusMark(tavusEntry())).toEqual([SID, null]);
    expect(ownedAnamMark(anamEntry())).toEqual([SID, null]);
    // Tavus stores 'ps_abc' as 'ps abc'.
    expect(ownedTavusMark(tavusEntry({ conversation_name: SID.replace('_', ' ') }))).toEqual([
      SID,
      null,
    ]);
  });

  it.each([
    { conversation_name: 'other-app-call' },
    { conversation_name: 'ps_short' },
    { conversation_name: null },
    { conversation_name: OTHER.replace('_', ' ') },
    { conversational_context: "Another app's context" },
    { conversational_context: null },
    { conversational_context: MARKED.replace(SID, OTHER) },
  ])('do not prove it for a Tavus call with %j', (changes) => {
    expect(ownedTavusMark(tavusEntry(changes))).toBeNull();
  });

  const label = `${CLIENT_LABEL} [[psdk:${SID}.${'c'.repeat(12)}]]`;
  it.each([
    { clientLabel: 'other-sdk' },
    { clientLabel: null },
    { personaConfig: { systemPrompt: "Another app's prompt" } },
    { personaConfig: {} },
    { personaConfig: null },
    { clientLabel: `${CLIENT_LABEL} [[psdk:${SID}]]` }, // names no attempt
    { clientLabel: `${label} and more` },
    { clientLabel: `other ${label}` },
  ])('do not prove it for an Anam call with %j', (changes) => {
    expect(ownedAnamMark(anamEntry(changes))).toBeNull();
  });

  it('are in the label for a persona hosted at Anam', () => {
    expect(ownedAnamMark({ clientLabel: label })).toEqual([SID, 'c'.repeat(12)]);
  });

  it('are never found by chance', async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string({ maxLength: 20 }), fc.string()), (entry) => {
        expect(ownedTavusMark(entry)).toBeNull();
        expect(ownedAnamMark(entry)).toBeNull();
      }),
    );
  });
});

it.each([
  ['2026-12-19T10:00:00.000000Z', '2026-12-19T10:00:00.000Z'],
  ['2026-12-19T10:00:00.123456Z', '2026-12-19T10:00:00.123Z'],
  ['2026-12-19T12:00:00+02:00', '2026-12-19T10:00:00.000Z'],
  ['2026-12-19 10:00:00Z', '2026-12-19T10:00:00.000Z'],
  ['2026-12-19T10:00:00', null],
  ['2026-13-40T10:00:00Z', null],
  ['not a time', null],
  [null, null],
])('reads the time %j', (value, expected) => {
  expect(parseTime(value)?.toISOString() ?? null).toBe(expected);
});

describe('listing Anam calls', () => {
  const page = (data: unknown[], next: number | null, more: Data = {}): { json: Data } => ({
    json: { data, meta: { next, lastPage: 1, ...more } },
  });

  it('returns only our open calls, however old', async () => {
    const { http, anam } = setUp();
    http.on(
      'GET',
      SESSIONS,
      page(
        [
          anamEntry(),
          anamEntry({ id: 'old', startTime: '2020-01-01T00:00:00Z' }),
          anamEntry({ id: 'a2', clientLabel: 'other-sdk' }),
          anamEntry({ id: 'a3', endTime: '2026-12-19T11:59:30.000Z' }),
          anamEntry({ id: 7 }),
          'junk',
        ],
        null,
      ),
    );
    expect(await anam.listActive()).toEqual([
      {
        providerSessionId: 'a1',
        sessionId: SID,
        attemptKey: null,
        createdAt: new Date('2026-12-19T11:59:00Z'),
      },
      {
        providerSessionId: 'old',
        sessionId: SID,
        attemptKey: null,
        createdAt: new Date('2020-01-01T00:00:00Z'),
      },
    ]);
    const { searchParams } = new URL(http.calls[0]?.url ?? '');
    expect(Object.fromEntries(searchParams)).toEqual({
      perPage: '100',
      page: '1',
      active: 'true',
      search: 'ixylor-persona',
    });
  });

  it('asks for one key when its id is known', async () => {
    const http = new MockHttp().on('GET', SESSIONS, page([], null));
    const anam = new AnamAdapter({ apiKey: 'k', apiKeyId: 'key-1', fetch: http.fetch });
    expect(anam.filteredListing).toBe(true);
    await anam.listActive();
    expect(http.calls[0]?.url).toContain('apiKeyId=key-1');
  });

  it('follows the pages', async () => {
    const { http, anam } = setUp();
    http.on('GET', SESSIONS, [
      page([anamEntry()], 2, { lastPage: 2 }),
      page([anamEntry({ id: 'a4' })], null, { lastPage: 2 }),
    ]);
    const calls = await anam.listActive();
    expect(calls.map(({ providerSessionId }) => providerSessionId)).toEqual(['a1', 'a4']);
  });

  it.each([
    ['has too many pages', [2, 3, 4].map((next) => page([anamEntry()], next))],
    ['skips a page', [page([anamEntry()], 5)]],
    ['has an empty page in the middle', [page([], 2)]],
    ['ends before its last page', [page([anamEntry()], null, { lastPage: 3 })]],
    ['has no page data', [{ json: { data: [anamEntry()] } }]],
    ['is no list', [{ json: [] }]],
  ])('reports what it read when the listing %s', async (_, replies) => {
    const { http, anam } = setUp();
    http.on('GET', SESSIONS, replies);
    await expect(anam.listActive({ maxPages: 3 })).rejects.toThrow('Incomplete Anam listing');
    expect(http.calls.length).toBeLessThanOrEqual(3);
  });

  it('counts the calls of the whole account', async () => {
    const { http, anam } = setUp();
    http.on('GET', `${SESSIONS}/concurrency`, [
      { json: { active: 4, limit: 30 } },
      { json: { active: 'x' } },
    ]);
    expect(await anam.accountActiveCount()).toBe(4);
    expect(await anam.accountActiveCount()).toBe(0);
  });
});

describe('listing Tavus calls', () => {
  it('returns only our open calls', async () => {
    const { http, tavus } = setUp();
    const data = [
      tavusEntry(),
      tavusEntry({ conversation_id: 'c2', conversation_name: 'other-app' }),
      tavusEntry({ conversation_id: 'c3', status: 'ended' }),
      tavusEntry({ conversation_id: '../x' }),
      'junk',
    ];
    http.on('GET', CONVERSATIONS, { json: { data, total_count: 5 } });
    expect(await tavus.listActive()).toEqual([
      {
        providerSessionId: 'c1',
        sessionId: SID,
        attemptKey: null,
        createdAt: new Date('2026-12-19T11:59:00Z'),
      },
    ]);
    expect(http.calls[0]?.url).toContain('status=active');
  });

  it('follows the pages until it has seen all', async () => {
    const { http, tavus } = setUp();
    http.on('GET', CONVERSATIONS, [
      { json: { conversations: [tavusEntry()], total_count: 2 } },
      { json: { data: [tavusEntry({ conversation_id: 'c9' })], total_count: 2 } },
    ]);
    const calls = await tavus.listActive();
    expect(calls.map(({ providerSessionId }) => providerSessionId)).toEqual(['c1', 'c9']);
  });

  it.each([
    ['is longer than the limit', { data: [tavusEntry()], total_count: 999 }, 2],
    ['has no total', { data: [tavusEntry()] }, 1],
    ['has an empty page too early', { data: [], total_count: 5 }, 1],
    ['is no list', { data: 'bad' }, 1],
  ])('reports what it read when the listing %s', async (_, json, requests) => {
    const { http, tavus } = setUp();
    http.on('GET', CONVERSATIONS, { json });
    await expect(tavus.listActive({ maxPages: 2 })).rejects.toThrow('Incomplete Tavus listing');
    expect(http.calls).toHaveLength(requests);
  });
});

describe('asking whose call it is', () => {
  it.each([
    [anamEntry(), true],
    [anamEntry({ clientLabel: 'other-sdk' }), false],
    [anamEntry({ personaConfig: { systemPrompt: MARKED.replace(SID, OTHER) } }), false],
    [[], false],
  ])('needs both marks at Anam (%#)', async (json, isOurs) => {
    const { http, anam } = setUp();
    http.on('GET', `${SESSIONS}/a1`, { json });
    expect(await anam.verifyOwner('a1', SID)).toBe(isOurs);
  });

  it.each([404, 503])('throws for status %i of Anam, so the server asks again', async (status) => {
    const { http, anam } = setUp();
    http.on('GET', `${SESSIONS}/a1`, { status });
    await expect(anam.verifyOwner('a1', SID)).rejects.toMatchObject({ status });
    await expect(anam.ownedAttempt('a1', SID)).rejects.toMatchObject({ status });
  });

  it.each([
    [tavusEntry(), 200, true],
    [tavusEntry({ conversation_name: 'other-app' }), 200, false],
    [[], 200, false],
    [{}, 404, false],
  ])('needs both marks at Tavus (%#)', async (json, status, isOurs) => {
    const { http, tavus } = setUp();
    http.on('GET', `${CONVERSATIONS}/c1`, { json, status });
    expect(await tavus.verifyOwner('c1', SID)).toBe(isOurs);
    expect(await tavus.ownedAttempt('c1', SID)).toBeNull();
  });

  it('gives the attempt a marker names', async () => {
    const { http, anam, tavus } = setUp();
    const marked = MARKED.replace(SID, `${SID}.${'d'.repeat(12)}`);
    http
      .on('GET', `${SESSIONS}/a1`, { json: anamEntry({ personaConfig: { systemPrompt: marked } }) })
      .on('GET', `${CONVERSATIONS}/c1`, { json: tavusEntry({ conversational_context: marked }) });
    expect(await anam.ownedAttempt('a1', SID)).toBe('d'.repeat(12));
    expect(await tavus.ownedAttempt('c1', SID)).toBe('d'.repeat(12));
    expect(await tavus.ownedAttempt('c1', OTHER)).toBeNull();
  });
});

describe('requests', () => {
  it('fail early without settings for the provider', async () => {
    const { anam, tavus } = setUp();
    const persona = { ...coach(), providers: { anam: null, tavus: null } };
    expect(() => tavus.conversationBody(sessionOf(persona), persona, 'pal')).toThrow(
      /providers\.tavus/,
    );
    expect(() => anam.tokenBody(sessionOf(persona, 'anam'), persona)).toThrow(/providers\.anam/);
    const noPal = coach({ providers: { tavus: { palId: null, tts: null } } });
    await expect(tavus.start(sessionOf(noPal), noPal)).rejects.toThrow(/pal_id/);
  });

  it('leave out what is not set', () => {
    const { tavus } = setUp();
    const persona = coach({ greeting: null, providers: { tavus: { tts: { model: null } } } });
    const config = persona.providers.tavus;
    expect(config && tavus.palBody(config, 'x').layers.tts).not.toHaveProperty('tts_model_name');
    const body = tavus.conversationBody(sessionOf(persona), persona, 'pal');
    expect(body).not.toHaveProperty('custom_greeting');
    expect(body).not.toHaveProperty('callback_url');
    expect(body).not.toHaveProperty('test_mode');
  });

  it('limit the cost of a call', () => {
    const { tavus, anam } = setUp();
    const persona = coach();
    expect(tavus.conversationBody(sessionOf(persona), persona, 'pal')).toMatchObject({
      require_auth: true,
      max_participants: 2,
      properties: {
        max_call_duration: 900,
        participant_left_timeout: 0,
        participant_absent_timeout: 60,
      },
    });
    expect(anam.tokenBody(sessionOf(persona, 'anam'), persona)).toMatchObject({
      clientLabel: CLIENT_LABEL,
      maxSessions: 1,
      expiresInSeconds: 120,
      personaConfig: { maxSessionLengthSeconds: 900, useFillerPhrases: false },
      sessionOptions: { dataRetention: { recording: false, transcripts: true } },
    });
  });

  it('make a Tavus call that cannot connect in dev mode', () => {
    const tavus = new TavusAdapter({ apiKey: 'k', devMode: true });
    expect(tavus.conversationBody(sessionOf(coach()), coach(), 'pal').test_mode).toBe(true);
  });

  it('never treat an id as a path', async () => {
    const { http, anam } = setUp();
    http.on('GET', /./, { status: 404 });
    for (const id of ['..', '.', 'a/b?c#d', "it's"]) await anam.readResource('voices', id);
    expect(http.calls.map(({ url }) => url.split('/v1/voices/')[1])).toEqual([
      '%252E%252E',
      '%252E',
      'a%2Fb%3Fc%23d',
      'it%27s',
    ]);
  });
});

describe('transcripts', () => {
  it('of Tavus hold the turns of both sides, with their times', async () => {
    const { http, tavus } = setUp();
    const transcript = [
      { role: 'system', content: 'ignored' },
      { role: 'user', content: 'hello', timestamp: 1.5, duration: 2, inference_id: 'i' },
      { role: 'assistant', content: 'hi', seconds_from_start: '3' },
      'junk',
    ];
    http.on('GET', `${CONVERSATIONS}/c1`, {
      json: {
        events: [
          { event_type: 'other', properties: {} },
          { event_type: 'application.transcription_ready', properties: { transcript } },
          { event_type: 'application.transcription_ready' },
        ],
      },
    });
    expect(await tavus.fetchTranscript('c1')).toMatchObject([
      {
        role: 'user',
        text: 'hello',
        source: 'provider',
        providerMeta: { timestamp: 1.5, duration: 2, inference_id: 'i' },
      },
      { role: 'assistant', text: 'hi', providerMeta: {} },
    ]);
    expect(http.calls[0]?.url).toContain('verbose=true');
  });

  it('of Tavus are null when there is none', async () => {
    const { http, tavus } = setUp();
    http.on('GET', `${CONVERSATIONS}/c1`, { status: 404 });
    expect(await tavus.fetchTranscript('c1')).toBeNull();
  });

  const url = `${SESSIONS}/a/transcript`;
  it('of Anam are asked for again until they are ready', async () => {
    const { http, anam, waits } = setUp();
    const wait = { status: 404, json: { error: 'transcript_in_progress' } };
    http.on('GET', url, [
      wait,
      wait,
      {
        json: {
          messages: [
            {
              role: 'user',
              message: 'hello',
              timestamp: '2026-12-19T10:00:00Z',
              speakingDurationSeconds: 1.5,
            },
            { role: 'persona', content: 'hi', wasInterrupted: true },
            { role: 'system', message: 'ignored' },
            { role: 'user' },
            'junk',
          ],
        },
      },
    ]);
    expect(await anam.fetchTranscript('a')).toMatchObject([
      {
        role: 'user',
        text: 'hello',
        interrupted: false,
        providerMeta: { timestamp: '2026-12-19T10:00:00Z', speaking_duration_seconds: 1.5 },
      },
      {
        role: 'assistant',
        text: 'hi',
        interrupted: true,
        providerMeta: { was_interrupted: true },
      },
    ]);
    expect(waits).toEqual([1000, 2000]);
    http.on('GET', url, wait);
    expect(await anam.fetchTranscript('a')).toBeNull();
  });

  it.each([404, 410])('of Anam are null for status %i', async (status) => {
    const { http, anam } = setUp();
    http.on('GET', url, { status });
    expect(await anam.fetchTranscript('a')).toBeNull();
  });

  it('of Anam throw for other errors', async () => {
    const { http, anam } = setUp();
    http.on('GET', url, [{ status: 500 }, connectError(), readError(), { text: 'no json' }]);
    await expect(anam.fetchTranscript('a')).rejects.toMatchObject({ status: 500 });
    await expect(anam.fetchTranscript('a')).rejects.toMatchObject({ dispatched: false });
    await expect(anam.fetchTranscript('a')).rejects.toMatchObject({ dispatched: true });
    await expect(anam.fetchTranscript('a')).rejects.toThrow(/invalid JSON/);
  });
});
