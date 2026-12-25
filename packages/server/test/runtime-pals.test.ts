/** Counterpart of `test_runtime_personas.py`: PALs made for the settings of a persona. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  InMemoryStore,
  parsePersona,
  PersonaServer,
  type Persona,
  type TavusPalStore,
} from '../src/index';
import { newSession } from '../src/models';
import type { TavusConfig } from '../src/persona';
import { TavusAdapter, type TavusOptions } from '../src/providers/tavus';
import { Gate, Logs, never, sayOk, send, until, type Data, type MockHttp } from './kit';
import { CONVERSATIONS, OUR_PAL, PALS, providers } from './live-kit';

const persona = (tavus: Data = {}, more: Data = {}): Persona =>
  parsePersona({
    name: 'coach',
    prompt: 'prompt',
    failover: {},
    providers: { tavus: { face_id: 'face', ...tavus } },
    ...more,
  });
const voice = (id: string): Persona =>
  persona({ tts: { engine: 'cartesia', external_voice_id: id } });
const configOf = ({ providers: { tavus } }: Persona): TavusConfig => {
  if (!tavus) throw new Error('No Tavus settings');
  return tavus;
};
const adapterFor = (http: MockHttp, options: Partial<TavusOptions> = {}): TavusAdapter =>
  new TavusAdapter({
    apiKey: 'tk',
    brainSecret: 'secret',
    callbackSecret: 'callback',
    publicBaseUrl: 'https://host',
    defaultPalId: 'default',
    fetch: http.fetch,
    logger: new Logs(),
    ...options,
  });

/** A path for a database in a folder of its own. */
function databasePath(): string {
  const folder = mkdtempSync(join(tmpdir(), 'pals-'));
  onTestFinished(() => {
    rmSync(folder, { recursive: true });
  });
  return join(folder, 'pals.sqlite');
}
const pagesOf = (http: MockHttp): string[] =>
  http.to('GET', PALS).map(({ url }) => new URL(url).searchParams.get('page') ?? '');

it('prefers the PAL of the persona, then its own settings, then the PAL of the server', async () => {
  const http: MockHttp = providers()
    .on('GET', new RegExp(`^${PALS}/(deployment|explicit)-pal$`), { json: OUR_PAL })
    .on('GET', `${PALS}/runtime-pal`, () => ({ json: http.to('POST', PALS).at(-1)?.body }))
    .on('POST', PALS, { json: { pal_id: 'runtime-pal' } });
  const env = {
    TAVUS_API_KEY: 'tk',
    TAVUS_PAL_ID: 'deployment-pal',
    PERSONA_BRAIN_SECRET: 'secret',
    PERSONA_PUBLIC_BASE_URL: 'https://host',
    PERSONA_TAVUS_CALLBACK_SECRET: 'callback',
    PERSONA_PROVIDER_ORDER: 'tavus',
  };
  process.env.PRIVATE_TTS_KEY = 'private-voice';
  onTestFinished(() => {
    delete process.env.PRIVATE_TTS_KEY;
  });
  const path = databasePath();
  const own = (index: number): Persona =>
    persona(
      {
        face_id: `face-${index}`,
        tts: {
          engine: 'cartesia',
          external_voice_id: 'voice',
          api_key_env: 'PRIVATE_TTS_KEY',
        },
      },
      { prompt: `private prompt ${index}`, greeting: `Hi ${index}` },
    );
  for (const one of [persona(), persona({ pal_id: 'explicit-pal' }), own(2), own(3)]) {
    const server = PersonaServer.fromEnv(
      {
        brain: sayOk,
        store: new InMemoryStore({ tavusPalCachePath: path }),
        fetch: http.fetch,
        logger: new Logs(),
      },
      env,
    );
    await server.start();
    const grant = await server.createSession(one);
    expect(JSON.stringify(grant)).not.toContain('private-voice');
    const ended = await send(server, 'POST', `/sessions/${grant.sessionId}/end`, {
      token: grant.clientToken,
    });
    expect(ended.status).toBe(200);
    await server.stop();
  }
  const rooms = http.to('POST', CONVERSATIONS).map(({ body }) => body as Data);
  expect(rooms.map(({ pal_id: id }) => id)).toEqual([
    'deployment-pal',
    'explicit-pal',
    'runtime-pal',
    'runtime-pal',
  ]);
  expect(rooms.at(-1)).toMatchObject({ face_id: 'face-3', custom_greeting: 'Hi 3' });
  const [made, ...others] = http.to('POST', PALS).map(({ body }) => body);
  expect(others).toEqual([]); // face, greeting and prompt make no difference
  expect(made).toMatchObject({
    pal_name: expect.stringMatching(/^ixylor-persona-runtime-[0-9a-f]{20}$/) as string,
    layers: { llm: { speculative_inference: false }, tts: { api_key: 'private-voice' } },
  });
  expect(JSON.stringify([made, rooms])).not.toContain('private prompt');
});

it('makes one PAL for two starts at the same time', async () => {
  const gate = new Gate();
  const http = providers().on('POST', PALS, async () => {
    await gate.opened;
    return { json: { pal_id: 'runtime-pal' } };
  });
  const adapter = adapterFor(http);
  const starts = ['1', '2'].map((digit) => {
    const session = newSession({
      id: `ps_${digit.repeat(26)}`,
      persona: voice('voice'),
      provider: 'tavus',
    });
    return adapter.start(session, session.persona);
  });
  await until(() => http.to('POST', PALS).length);
  gate.open();
  await Promise.all(starts);
  expect(http.to('GET', PALS)).toHaveLength(1);
  expect(http.to('POST', PALS)).toHaveLength(1);
  expect(http.to('POST', CONVERSATIONS)).toHaveLength(2);
});

it('finds its PAL by the exact name after a restart', async () => {
  const http = providers().on('POST', PALS, { json: { pal_id: 'existing' } });
  const config = configOf(voice('voice'));
  expect(await adapterFor(http).runtimePal(config)).toBe('existing');
  const made = http.to('POST', PALS)[0]?.body as Data;
  http.on('GET', `${PALS}/existing`, { json: made }).on('GET', PALS, [
    {
      json: {
        data: [{ pal_name: `${String(made.pal_name)}-copy`, pal_id: 'o' }],
        total_count: 2,
      },
    },
    { json: { data: [{ pal_name: made.pal_name, pal_id: 'existing' }], total_count: 2 } },
  ]);
  const restarted = adapterFor(http);
  for (let i = 0; i < 2; i += 1) expect(await restarted.runtimePal(config)).toBe('existing');
  expect(http.to('POST', PALS)).toHaveLength(1);
  expect(pagesOf(http)).toEqual(['1', '1', '2']);
});

it.each([
  { status: 503 },
  { text: 'broken' },
  { json: { data: {}, total_count: 1 } },
  {
    json: {
      data: [
        null,
        { pal_name: 'customer-pal', pal_id: 'foreign' },
        { pal_name: 'ixylor-persona-runtime-12345678901234567890', pal_id: 'other' },
      ],
      total_count: 3,
    },
  },
])('makes a PAL when the listing shows none: %j', async (reply) => {
  const http = providers().on('GET', PALS, reply);
  expect(await adapterFor(http).runtimePal(configOf(voice('voice')))).toBe('runtime');
  expect(http.to('GET', PALS)).toHaveLength(1);
  expect(http.to('POST', PALS)).toHaveLength(1);
});

it('reads at most 50 pages of a listing', async () => {
  const data = [{ pal_name: 'customer-pal', pal_id: 'foreign' }];
  const http = providers().on('GET', PALS, { json: { data, total_count: 10_000 } });
  expect(await adapterFor(http).runtimePal(configOf(voice('voice')))).toBe('runtime');
  expect(pagesOf(http)).toEqual(Array.from({ length: 50 }, (_, i) => String(i + 1)));
});

describe.each([true, false])('the cache of PALs; in a file: %s', (isFile) => {
  const makeStore = (): InMemoryStore =>
    new InMemoryStore(isFile ? { tavusPalCachePath: databasePath() } : {});

  it('forgets the one used longest ago when it has 128', async () => {
    let made = 0;
    const http = providers().on('POST', PALS, () => ({ json: { pal_id: `pal-${made++}` } }));
    const store = makeStore();
    const adapter = adapterFor(http, { palStore: store });
    const select = (i: number): Promise<string> =>
      adapter.runtimePal(configOf(voice(`voice-${i}`)));
    for (let i = 0; i < 128; i += 1) expect(await select(i)).toBe(`pal-${i}`);
    expect(await select(0)).toBe('pal-0');
    expect(await select(128)).toBe('pal-128');
    const kept = Object.values(await store.loadTavusPals());
    expect(kept).toHaveLength(128);
    expect(kept).not.toContain('pal-1');
    const forgotten = http.to('POST', PALS)[1]?.body as Data;
    http.on('GET', `${PALS}/pal-1`, { json: forgotten }).on('GET', PALS, {
      json: { data: [{ pal_name: forgotten.pal_name, pal_id: 'pal-1' }], total_count: 1 },
    });
    expect(await select(1)).toBe('pal-1');
    expect(http.to('GET', PALS)).toHaveLength(130);
    expect(http.to('POST', PALS)).toHaveLength(129);
  });

  it('is not trusted when the PAL is gone', async () => {
    const http = providers();
    const store = makeStore();
    const config = configOf(voice('voice'));
    const adapter = adapterFor(http, { palStore: store });
    await store.saveTavusPal(adapter.runtimeBody(config).digest, 'gone');
    http.on('GET', `${PALS}/gone`, { status: 404 });
    expect(await adapter.runtimePal(config)).toBe('runtime');
    expect(Object.values(await store.loadTavusPals())).toEqual(['runtime']);
  });
});

it('says when the file of the cache cannot be used', async () => {
  const store: TavusPalStore = new InMemoryStore({ tavusPalCachePath: tmpdir() });
  const adapter = adapterFor(providers(), { palStore: store });
  await expect(adapter.runtimePal(configOf(voice('voice')))).rejects.toMatchObject({
    code: 'tavus_pal_cache_unavailable',
    httpStatus: 503,
  });
});

it.each([
  ['pal', PALS, 'TimeoutError'],
  ['conversation', CONVERSATIONS, 'AmbiguousStartError'],
])('has one time limit for the PAL and the call: %s hangs', async (_, url, name) => {
  const http = providers().on('POST', url, () => never);
  const slow = voice('voice');
  slow.failover.startTimeoutMs = 50;
  const session = newSession({ id: `ps_${'a'.repeat(26)}`, persona: slow, provider: 'tavus' });
  const adapter = adapterFor(http);
  await expect(adapter.start(session, slow)).rejects.toMatchObject({ name });
  adapter.close();
});

it('refuses a PAL with its name that somebody else made', async () => {
  const http = providers();
  const adapter = adapterFor(http);
  const config = configOf(voice('voice'));
  const { name } = adapter.runtimeBody(config);
  http
    .on('GET', PALS, { json: { data: [{ pal_name: name, pal_id: 'foreign' }] } })
    .on('GET', `${PALS}/foreign`, { json: { pal_name: name, layers: {} } });
  await expect(adapter.runtimePal(config)).rejects.toMatchObject({ code: 'tavus_pal_foreign' });
  expect(http.to('POST', PALS)).toEqual([]);
});

it('finds the PAL that the Python server made for the same settings', () => {
  // Made with the Python SDK; both hash the same JSON.
  const config = configOf(
    persona({
      tts: { engine: 'elevenlabs', external_voice_id: 'v-é😀', model: 'm"1' },
      perception: 'raven-1',
      turn_taking_patience: 'high',
    }),
  );
  expect(adapterFor(providers()).runtimeBody(config).digest).toBe(
    '2582735cba004dcaa4cf029aa6304d982b5cd57594fcfee51a2340c729af6afe',
  );
});
