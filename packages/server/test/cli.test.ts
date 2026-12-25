/** Counterpart of `test_brain_cli.py`, `test_cli_dispatch.py`, `test_first_run.py` and the commands in `test_cost_safety.py`. */
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadEnvFile } from '../src/cli/env-file';
import { processIo, type Io } from '../src/cli/io';
import { main } from '../src/cli/main';
import { connectError, FIXTURES, MockHttp, type Data } from './kit';

const LLMS = 'https://api.anam.ai/v1/llms';
const PALS = 'https://tavusapi.com/v2/pals';
const HEALTH = 'https://host/persona/health';
const BRAIN = 'https://host/persona/brain/v1/chat/completions';
const ANAM_SESSIONS = 'https://api.anam.ai/v1/sessions';
const CONVERSATIONS = 'https://tavusapi.com/v2/conversations';
const unauthorized = { status: 401, json: { detail: { error: 'unauthorized' } } };

const folder = (): string => mkdtempSync(join(tmpdir(), 'persona-cli-'));

function personaFile(persona: Data): string {
  const file = join(folder(), 'persona.json');
  writeFileSync(file, JSON.stringify(persona));
  return file;
}

const coachData = (tavus: Data = {}, more: Data = {}): Data => ({
  name: 'coach',
  prompt: 'You are a calm coach.',
  failover: { order: ['anam', 'tavus'] },
  providers: {
    anam: { avatar_id: 'a1', voice_id: 'v1' },
    tavus: {
      face_id: 'f1',
      pal_id: 'p1',
      tts: { engine: 'cartesia', external_voice_id: 'v2', model: 'sonic-3' },
      ...tavus,
    },
  },
  ...more,
});

class Terminal {
  readonly out: string[] = [];
  readonly err: string[] = [];
  readonly http = new MockHttp().on('GET', HEALTH, { json: { ok: true } });
  readonly waits: number[] = [];
  readonly questions: string[] = [];
  elapsed = 0;
  answer: string | null = null;
  readonly io: Io;

  constructor(env: Record<string, string> = {}, changes: Partial<Io> = {}) {
    this.io = {
      env,
      out: (line) => this.out.push(line),
      err: (line) => this.err.push(line),
      fetch: this.http.fetch,
      resolveHost: async (host) => {
        expect(host).toBe('host');
      },
      sleep: async (ms) => {
        this.waits.push(ms);
        this.elapsed += ms;
      },
      now: () => this.elapsed,
      isInteractive: () => false,
      ask: async (question) => {
        this.questions.push(question);
        if (this.answer === null) throw new Error('closed');
        return this.answer;
      },
      ...changes,
    };
  }

  /** Run a command with an empty environment file, so none of this computer is read. */
  run(...argv: string[]): Promise<number> {
    const file = join(folder(), 'empty.env');
    writeFileSync(file, '');
    return main(['--env-file', file, ...argv], this.io);
  }

  /** What was printed besides notes about voices. */
  get results(): string[] {
    return this.out.filter((line) => !line.startsWith('WARNING coach: voice'));
  }
  get stdout(): string {
    return this.out.join('\n');
  }
  get stderr(): string {
    return this.err.join('\n');
  }
}

const KEYS = {
  PERSONA_BRAIN_SECRET: 'brain-secret',
  ANAM_API_KEY: 'anam-key',
  TAVUS_API_KEY: 'tavus-key',
};
const REGISTERED = { ...KEYS, ANAM_LLM_ID: 'llm-old', TAVUS_PAL_ID: 'deployment-old' };
const SETUP = ['setup', '--public-base-url', 'https://host'];

function mockOwned(http: MockHttp): MockHttp {
  http.on('GET', `${LLMS}/llm-old`, {
    json: { modelName: 'ixylor-persona-brain', urls: [{ url: 'https://host/persona/brain' }] },
  });
  for (const id of ['p1', 'deployment-old'])
    http.on('GET', `${PALS}/${id}`, {
      json: {
        layers: {
          llm: { model: 'ixylor-persona-brain', base_url: 'https://host/persona/brain/v1' },
        },
      },
    });
  return http;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('setup', () => {
  it('prints the requests of a dry run without secrets', async () => {
    const t = new Terminal({ PERSONA_BRAIN_SECRET: 'topsecret' });
    const personas = personaFile(coachData({ pal_id: null }));
    expect(await t.run(...SETUP, '--personas', personas, '--dry-run')).toBe(0);
    expect(t.stdout).toContain('"secret":"***"');
    expect(t.stdout).toContain('"api_key":"***"');
    expect(t.stdout).not.toContain('topsecret');
    expect(t.http.calls).toEqual([]);
  });

  it.each([[], ['--replace']])('registers what is missing %j', async (...flags) => {
    const t = new Terminal(KEYS);
    t.http.on('POST', LLMS, { json: { id: 'llm' } }).on('POST', PALS, { json: { pal_id: 'pal' } });
    const personas = personaFile(coachData({ pal_id: null }));
    expect(await t.run(...SETUP, '--personas', personas, ...flags)).toBe(0);
    expect(t.results).toEqual(['ANAM_LLM_ID=llm', 'TAVUS_PAL_ID=pal']);
    expect(t.http.to('POST', LLMS)[0]?.headers.get('authorization')).toBe('Bearer anam-key');
    expect(t.http.to('POST', PALS)[0]?.headers.get('x-api-key')).toBe('tavus-key');
  });

  it('keeps what is registered', async () => {
    const t = new Terminal(REGISTERED);
    expect(await t.run(...SETUP, '--personas', FIXTURES)).toBe(0);
    expect(t.results.map((line) => line.split(' (')[0])).toEqual([
      'ANAM_LLM_ID=llm-old kept',
      'coach PAL_ID=p1 kept',
      'TAVUS_PAL_ID=deployment-old kept',
    ]);
  });

  it('changes what is registered with --replace', async () => {
    const t = new Terminal(REGISTERED);
    mockOwned(t.http)
      .on('PUT', `${LLMS}/llm-old`, { status: 204 })
      .on('PATCH', /\/pals\//, { status: 204 });
    expect(await t.run(...SETUP, '--personas', FIXTURES, '--replace')).toBe(0);
    expect(t.http.to('PUT', LLMS + '/llm-old')[0]?.body).toEqual({
      displayName: 'Ixylor Persona Brain',
      llmFormat: 'openai',
      urls: [{ url: 'https://host/persona/brain' }],
      modelName: 'ixylor-persona-brain',
      secret: 'brain-secret',
    });
    const replace = (path: string, value: unknown): Data => ({ op: 'replace', path, value });
    expect(t.http.to('PATCH', `${PALS}/p1`)[0]?.body).toEqual([
      replace('/pal_name', 'coach'),
      replace('/pipeline_mode', 'full'),
      replace('/system_prompt', 'You are a voice avatar. Replies are generated externally.'),
      replace('/default_face_id', 'f1'),
      replace('/layers', {
        llm: {
          model: 'ixylor-persona-brain',
          base_url: 'https://host/persona/brain/v1',
          api_key: 'brain-secret',
          speculative_inference: false,
        },
        tts: { tts_engine: 'cartesia', external_voice_id: 'v2', tts_model_name: 'sonic-3' },
        perception: { perception_model: 'off' },
        conversational_flow: { turn_taking_patience: 'medium' },
      }),
    ]);
    expect(t.results).toEqual([
      'ANAM_LLM_ID=llm-old updated',
      'coach PAL_ID=p1 updated',
      'TAVUS_PAL_ID=deployment-old updated',
    ]);
  });

  it('makes a new one when the registered one is gone', async () => {
    const t = new Terminal(REGISTERED);
    mockOwned(t.http)
      .on('PUT', `${LLMS}/llm-old`, { status: 404 })
      .on('POST', LLMS, { status: 201, json: { id: 'llm-new' } })
      .on('PATCH', /\/pals\//, { status: 404 })
      .on('POST', PALS, { status: 201, json: { pal_id: 'pal-new' } });
    expect(await t.run(...SETUP, '--personas', FIXTURES, '--replace')).toBe(0);
    expect(t.http.calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `GET ${HEALTH}`,
      `GET ${LLMS}/llm-old`,
      `PUT ${LLMS}/llm-old`,
      `POST ${LLMS}`,
      `GET ${PALS}/p1`,
      `PATCH ${PALS}/p1`,
      `POST ${PALS}`,
      `GET ${PALS}/deployment-old`,
      `PATCH ${PALS}/deployment-old`,
      `POST ${PALS}`,
    ]);
    expect(t.out).toContain('ANAM_LLM_ID=llm-new');
    expect(t.out).toContain('coach PAL_ID=pal-new');
  });

  it.each([
    ['llm', { json: { modelName: 'other', urls: [] } }],
    ['llm', { text: 'not json' }],
    ['pal', { json: { layers: { llm: { model: 'other' } } } }],
    ['pal', { text: 'not json' }],
  ])('never replaces a %s that is not proven ours', async (kind, reply) => {
    const t = new Terminal(REGISTERED);
    mockOwned(t.http)
      .on('PUT', `${LLMS}/llm-old`, { status: 204 })
      .on('GET', kind === 'llm' ? `${LLMS}/llm-old` : `${PALS}/p1`, reply);
    expect(await t.run(...SETUP, '--personas', FIXTURES, '--replace')).toBe(1);
    expect(t.stderr).toMatch(/SDK ownership could not be verified/);
    expect(t.http.to('PATCH', /./)).toEqual([]);
  });

  it.each(['anam', 'tavus'])('hides secrets when %s refuses', async (provider) => {
    for (const status of [307, 500]) {
      const t = new Terminal(REGISTERED);
      const refusal = {
        status,
        headers: { location: 'https://provider.example/brain-secret' },
        json: { error: 'brain-secret, anam-key, tavus-key' },
      };
      mockOwned(t.http)
        .on('PUT', `${LLMS}/llm-old`, provider === 'anam' ? refusal : { status: 204 })
        .on('PATCH', `${PALS}/p1`, refusal);
      expect(await t.run(...SETUP, '--personas', FIXTURES, '--replace')).toBe(2);
      expect(t.stderr).toContain(`HTTP ${status}`);
      expect(t.stdout + t.stderr).not.toMatch(/brain-secret|anam-key|tavus-key/);
    }
  });

  it('names the resource that was refused and shows a short, masked reason', async () => {
    for (const provider of ['Anam', 'Tavus'])
      for (const isReplacing of [true, false]) {
        const t = new Terminal({
          ...KEYS,
          PERSONA_TAVUS_CALLBACK_SECRET: 'abc/def+g=',
          TAVUS_PAL_ID: isReplacing ? 'deployment-old' : '',
          ANAM_LLM_ID: isReplacing ? 'llm-old' : '',
        });
        const refusal = {
          status: 400,
          text:
            '{"error":"Invalid model brain-secret anam-key tavus-key \\u0085","data":' +
            '{"apiKey":"unknown-private-credential","wrapped":"abc\\/def+g="},' +
            `"padding":"${'ü'.repeat(1200)}"}`,
        };
        mockOwned(t.http)
          .on(isReplacing ? 'PATCH' : 'POST', isReplacing ? `${PALS}/p1` : PALS, refusal)
          .on(
            isReplacing ? 'PUT' : 'POST',
            isReplacing ? `${LLMS}/llm-old` : LLMS,
            provider === 'Anam' ? refusal : { json: { id: 'llm' } },
          );
        const flags = isReplacing ? ['--replace'] : [];
        expect(await t.run(...SETUP, '--personas', FIXTURES, ...flags)).toBe(2);
        expect(t.stderr).toContain(provider);
        expect(t.stderr).toContain('HTTP 400');
        expect(t.stderr).toContain('Invalid model *** *** ***');
        expect(t.stderr).toContain(isReplacing ? 'update' : 'create');
        if (isReplacing) expect(t.stderr).toContain(provider === 'Anam' ? 'llm-old' : 'p1');
        expect(t.stderr).not.toMatch(/brain-secret|anam-key|tavus-key|unknown-private|abc|\ufffd/);
        expect(Buffer.byteLength(t.stderr)).toBeLessThan(1150);
      }
  });

  it('shows no key when a request cannot be sent', async () => {
    const t = new Terminal({ ...REGISTERED, ANAM_API_KEY: 'anam\u2028key' });
    expect(await t.run(...SETUP, '--replace', '--personas', FIXTURES)).toBe(2);
    expect(t.stderr).toBe('GET provider request has invalid headers');
    const down = new Terminal(REGISTERED);
    mockOwned(down.http).on('PUT', `${LLMS}/llm-old`, connectError());
    expect(await down.run(...SETUP, '--replace', '--personas', FIXTURES)).toBe(2);
    expect(down.stderr).toBe('PUT provider request failed');
  });

  it('masks every secret of a dry run with --replace', async () => {
    const t = new Terminal({ ...REGISTERED, PRIVATE_TTS_KEY: 'private-voice-key' });
    const tts = {
      engine: 'cartesia',
      external_voice_id: 'v2',
      api_key_env: 'PRIVATE_TTS_KEY',
    };
    const personas = personaFile(coachData({ tts }));
    expect(await t.run(...SETUP, '--personas', personas, '--replace', '--dry-run')).toBe(0);
    expect(t.http.calls).toEqual([]);
    const printed = (start: string): unknown =>
      JSON.parse(t.out.find((line) => line.startsWith(start))?.slice(start.length) ?? '');
    expect(printed(`PUT ${LLMS}/llm-old `)).toMatchObject({ secret: '***' });
    const changes = printed(`PATCH ${PALS}/p1 `) as { path: string; value: unknown }[];
    expect(changes.find(({ path }) => path === '/layers')?.value).toMatchObject({
      llm: { api_key: '***' },
      tts: { api_key: '***' },
    });
    expect(t.stdout).not.toMatch(/brain-secret|private-voice-key|anam-key|tavus-key/);
  });

  it('makes one resource per provider without persona files', async () => {
    const t = new Terminal({
      ...KEYS,
      PERSONA_PROVIDER_ORDER: 'anam,tavus',
      TAVUS_DEFAULT_FACE_ID: 'deployment-face',
    });
    t.http
      .on('POST', LLMS, { json: { id: 'deployment-llm' } })
      .on('POST', PALS, { json: { pal_id: 'deployment-pal' } });
    expect(await t.run(...SETUP)).toBe(0);
    expect(t.http.to('POST', PALS)[0]?.body).toMatchObject({ default_face_id: 'deployment-face' });
    expect(t.out).toEqual(['ANAM_LLM_ID=deployment-llm', 'TAVUS_PAL_ID=deployment-pal']);
  });

  it.each([true, false])('waits until the server can be reached: %s', async (isReady) => {
    let lookups = 0;
    const t = new Terminal(
      { PERSONA_BRAIN_SECRET: 's', ANAM_API_KEY: 'k', PERSONA_PROVIDER_ORDER: 'anam' },
      {
        resolveHost: async () => {
          lookups += 1;
          if (lookups === 1) throw new Error('still propagating');
        },
      },
    );
    t.http
      .on('GET', HEALTH, [
        { json: { ok: 'true' } },
        { status: isReady ? 200 : 503, json: { ok: true } },
      ])
      .on('POST', LLMS, { json: { id: 'llm' } });
    expect(await t.run(...SETUP, '--wait-seconds', '2')).toBe(isReady ? 0 : 1);
    const urls = t.http.calls.map(({ url }) => url);
    expect(urls).toEqual(isReady ? [HEALTH, HEALTH, LLMS] : [HEALTH, HEALTH]);
    expect(t.waits).toEqual(isReady ? [500, 1000] : [500, 1000, 500]);
    if (!isReady) expect(t.stderr).toContain(HEALTH);
  });

  it('names the missing variables before it asks any provider', async () => {
    const t = new Terminal({ ANAM_API_KEY: 'available' });
    expect(await t.run(...SETUP, '--personas', FIXTURES)).toBe(1);
    expect(t.stderr).toBe(
      'Setup requires these environment variables: PERSONA_BRAIN_SECRET, TAVUS_API_KEY',
    );
    expect(t.http.calls).toEqual([]);
    const none = new Terminal();
    await none.run(...SETUP);
    expect(none.stderr).toContain('ANAM_API_KEY, PERSONA_BRAIN_SECRET, TAVUS_API_KEY');
  });

  it('names the keys a persona without an order could use', async () => {
    const t = new Terminal({ PERSONA_BRAIN_SECRET: 's' });
    const personas = personaFile(coachData({}, { failover: {} }));
    expect(await t.run(...SETUP, '--personas', personas)).toBe(1);
    expect(t.stderr).toContain('ANAM_API_KEY, TAVUS_API_KEY');
  });

  it('uses only the providers with a key for a persona without an order', async () => {
    const t = new Terminal({ PERSONA_BRAIN_SECRET: 's', ANAM_API_KEY: 'k' });
    t.http.on('POST', LLMS, { json: { id: 'llm' } });
    const personas = personaFile(coachData({}, { failover: {} }));
    expect(await t.run(...SETUP, '--personas', personas)).toBe(0);
    expect(t.out).toEqual(['ANAM_LLM_ID=llm']);
  });

  it('previews every provider when there is no key at all', async () => {
    const t = new Terminal();
    expect(await t.run(...SETUP, '--dry-run')).toBe(0);
    expect(t.stdout).toContain(LLMS);
    expect(t.stdout).toContain('Live setup needs ANAM_API_KEY or TAVUS_API_KEY.');
    expect(t.stdout).toContain('"default_face_id":"<TAVUS_DEFAULT_FACE_ID>"');
  });

  it('previews only Anam when only Anam has a key, and needs a face for Tavus', async () => {
    const anam = new Terminal({ ANAM_API_KEY: 'key' });
    expect(await anam.run(...SETUP, '--dry-run')).toBe(0);
    expect(anam.stdout).toContain(LLMS);
    expect(anam.stdout).not.toContain(PALS);
    const tavus = new Terminal({ TAVUS_API_KEY: 'key' });
    expect(await tavus.run(...SETUP, '--dry-run')).toBe(1);
    expect(tavus.stderr).toMatch(/variables: TAVUS_DEFAULT_FACE_ID$/);
  });

  it('refuses to use one PAL in two ways', async () => {
    const t = new Terminal({ ...REGISTERED, TAVUS_PAL_ID: 'p1' });
    expect(await t.run(...SETUP, '--personas', FIXTURES, '--replace')).toBe(1);
    expect(t.stderr).toBe("Conflicting setup settings for Tavus PAL 'p1'.");
    const two = personaFile([
      coachData(),
      coachData({ face_id: 'other' }, { name: 'second' }),
    ] as unknown as Data);
    const conflicting = new Terminal(REGISTERED);
    expect(await conflicting.run(...SETUP, '--personas', two, '--replace')).toBe(1);
    expect(conflicting.stderr).toContain('Conflicting');
  });

  it('has nothing to do when the providers host the brain', async () => {
    const t = new Terminal({ ...KEYS, PERSONA_BRAIN_MODE: 'provider' });
    expect(await t.run(...SETUP)).toBe(0);
    const hosted = personaFile(
      coachData(
        { tts: null },
        {
          providers: {
            anam: { persona_id: 'saved' },
            tavus: { face_id: 'f', pal_id: 'hosted' },
          },
        },
      ),
    );
    expect(await t.run(...SETUP, '--personas', hosted)).toBe(0);
    expect(new Set(t.out)).toEqual(new Set(['Provider-hosted brain mode: setup is unnecessary.']));
  });

  it('never replaces a resource a persona uses as hosted', async () => {
    const t = new Terminal({ ...REGISTERED, TAVUS_PAL_ID: 'hosted', TAVUS_DEFAULT_FACE_ID: 'f' });
    const persona = coachData({ pal_id: 'hosted', tts: null, brain: 'provider' });
    expect(await t.run(...SETUP, '--personas', personaFile(persona), '--replace')).toBe(1);
    expect(t.stderr).toMatch(/refuses to replace tavus resource 'hosted'/);
    expect(t.http.calls).toEqual([]);
  });

  it('stops for voices that can never match and for a missing voice key', async () => {
    const t = new Terminal(KEYS);
    const persona = coachData({
      tts: { engine: 'cartesia', external_voice_id: 'v', api_key_env: 'VOICE_KEY' },
    });
    (persona.providers as Data).anam = {
      avatar_id: 'a',
      voice_id: 'v',
      voice_source: { vendor: 'fish', voice_id: 'f' },
    };
    expect(await t.run(...SETUP, '--personas', personaFile(persona))).toBe(1);
    expect(t.stdout).toMatch(/^ERROR coach: voice parity impossible/m);
    expect(t.stderr).toMatch(/Setup stopped: .*impossible.*VOICE_KEY is not set/);
  });

  it.each([
    ['http://host', /HTTPS URL/],
    ['https:', /HTTPS URL/],
    ['https://host?x=1', /HTTPS URL/],
    ['https://host#top', /HTTPS URL/],
    ['https://user:pw@host', /credentials/],
  ])('refuses the address %s', async (url, message) => {
    const t = new Terminal(KEYS);
    expect(await t.run('setup', '--public-base-url', url)).toBe(1);
    expect(t.stderr).toMatch(message);
  });

  it.each(['0', '-1', 'soon', 'Infinity'])('refuses to wait %s seconds', async (seconds) => {
    const t = new Terminal(KEYS);
    expect(await t.run(...SETUP, `--wait-seconds=${seconds}`)).toBe(1);
    expect(t.stderr).toContain('--wait-seconds');
  });

  it('reports a broken persona file and provider order', async () => {
    const t = new Terminal(KEYS);
    expect(await t.run(...SETUP, '--personas', personaFile({ name: 'x' }))).toBe(1);
    expect(t.stderr).toContain('failover: Field required');
    const order = new Terminal({ ...KEYS, PERSONA_PROVIDER_ORDER: 'anam,,tavus' });
    expect(await order.run(...SETUP)).toBe(1);
    expect(order.stderr).toContain('empty entry');
  });
});

describe('check', () => {
  const env = {
    PERSONA_PROVIDER_ORDER: 'anam',
    PERSONA_PUBLIC_BASE_URL: 'https://host',
    PERSONA_BRAIN_SECRET: 'brain-secret',
    ANAM_API_KEY: 'anam-key',
    ANAM_LLM_ID: 'llm',
  };
  const checked = (changes: Record<string, string> = {}): Terminal => {
    const t = new Terminal({ ...env, ...changes });
    t.http.on('POST', BRAIN, unauthorized);
    return t;
  };

  it('passes for a healthy SDK server only', async () => {
    const t = checked();
    expect(await t.run('check')).toBe(0);
    expect(t.stdout).toContain(`HTTPS health OK at ${HEALTH}`);
    const [request] = t.http.to('POST', BRAIN);
    expect(request?.headers.get('authorization')).toMatch(/^Bearer ixylor-check-/);
    const proxy = checked();
    proxy.http.on('POST', BRAIN, { status: 401, json: { error: 'from proxy' } });
    expect(await proxy.run('check')).toBe(2);
    expect(proxy.stderr).toContain("did not return the SDK's 401 (HTTP 401)");
  });

  it('lists everything that is missing', async () => {
    const t = checked({ PERSONA_PROVIDER_ORDER: 'anam,tavus', ANAM_LLM_ID: '' });
    t.http.on('GET', HEALTH, { status: 404 }).on('POST', BRAIN, { status: 401, text: 'not json' });
    expect(await t.run('check')).toBe(2);
    for (const missing of [
      'ANAM_LLM_ID',
      'TAVUS_API_KEY',
      'TAVUS_PAL_ID',
      'PERSONA_TAVUS_CALLBACK_SECRET',
      HEALTH,
      BRAIN,
    ])
      expect(t.stderr).toContain(missing);
    const nothing = new Terminal();
    expect(await nothing.run('check')).toBe(2);
    expect(nothing.stderr).toContain('Set ANAM_API_KEY or TAVUS_API_KEY for the deployment.');
    expect(nothing.stderr).toContain('--public-base-url');
  });

  it('can verify the real secret', async () => {
    const t = checked();
    t.http.on('POST', BRAIN, [unauthorized, { status: 400, json: { error: 'invalid_request' } }]);
    expect(await t.run('check', '--verify-brain-secret')).toBe(0);
    const [, second] = t.http.to('POST', BRAIN);
    expect(second?.headers.get('authorization')).toBe('Bearer brain-secret');
    expect(second?.body).toEqual({});
    expect(t.stdout).not.toContain('brain-secret');
    const refused = checked();
    expect(await refused.run('check', '--verify-brain-secret')).toBe(2);
    expect(refused.stderr).toContain('Could not verify the configured brain secret');
  });

  it.each(['', 'x'.repeat(257)])(
    'checks the callback secret also with an Anam order',
    async (secret) => {
      const t = checked({ TAVUS_API_KEY: 'key', PERSONA_TAVUS_CALLBACK_SECRET: secret });
      expect(await t.run('check')).toBe(2);
      expect(t.stderr).toContain('PERSONA_TAVUS_CALLBACK_SECRET');
    },
  );

  it('needs no server of ours when the providers host the brain', async () => {
    const t = new Terminal({ PERSONA_BRAIN_MODE: 'provider', TAVUS_API_KEY: 'key' });
    expect(await t.run('check')).toBe(0);
    expect(t.stdout).toContain('setup is unnecessary');
    const broken = new Terminal({ PERSONA_BRAIN_MODE: 'provider' });
    expect(await broken.run('check')).toBe(2);
    const unknown = checked({ PERSONA_BRAIN_MODE: 'other' });
    expect(await unknown.run('check')).toBe(2);
    expect(unknown.stderr).toContain('PERSONA_BRAIN_MODE');
  });

  it('reports a wrong order and address', async () => {
    const t = checked({ PERSONA_PROVIDER_ORDER: 'other', PERSONA_BRAIN_ORDER: 'other' });
    expect(await t.run('check', '--public-base-url', 'http://host')).toBe(2);
    expect(t.stderr).toContain("unknown provider 'other'");
    expect(t.stderr).toContain('built-in brain names');
    expect(t.stderr).toContain('HTTPS URL');
  });

  const azure = {
    PERSONA_BRAIN_ORDER: 'azure',
    AZURE_OPENAI_ENDPOINT: 'https://azure.invalid',
    AZURE_OPENAI_DEPLOYMENT: 'demo',
    AZURE_OPENAI_API_KEY: 'azure-secret',
    AZURE_OPENAI_API_VERSION: '2024-10-21',
  };

  it.each([true, false])('asks the first model once: works %s', async (isHealthy) => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      requests.push(input instanceof Request ? input.url : String(input));
      return isHealthy
        ? new Response('data: {"choices": [{"delta": {"content": "OK"}}]}\n\ndata: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          })
        : Response.json({ error: { message: 'azure-secret' } }, { status: 401 });
    });
    const t = checked(azure);
    expect(await t.run('check', '--brain')).toBe(isHealthy ? 0 : 2);
    expect(requests).toEqual([
      'https://azure.invalid/openai/deployments/demo/chat/completions?api-version=2024-10-21',
    ]);
    expect(t.stdout + t.stderr).not.toContain('azure-secret');
    if (isHealthy) expect(t.stdout).toContain('Brain azure first tokens in 0 ms: "OK"');
    else expect(t.stderr).toContain('Brain azure check failed');
  });

  it('explains what the model check needs', async () => {
    const t = checked();
    expect(await t.run('check', '--brain')).toBe(2);
    expect(t.stderr).toContain('Set PERSONA_BRAIN_ORDER');
    const { AZURE_OPENAI_API_VERSION: _version, ...incomplete } = azure;
    const missing = checked(incomplete);
    expect(await missing.run('check', '--brain')).toBe(2);
    expect(missing.stderr).toContain('AZURE_OPENAI_API_VERSION');
  });
});

const OURS_TAVUS = `ps_${'1'.repeat(26)}`;
const OURS_ANAM = `ps_${'2'.repeat(26)}`;

/** Shared accounts: each provider has one call of the SDK and calls of other apps. */
function mockAccounts(http: MockHttp): MockHttp {
  const conversation = (id: string, name: string, context: string): Data => ({
    conversation_id: id,
    conversation_name: name,
    conversational_context: context,
    status: 'active',
    created_at: '2026-12-19T10:00:00.000000Z',
  });
  const session = (id: string, sid: string | null, clientLabel: string): Data => ({
    id,
    clientLabel,
    personaConfig: { systemPrompt: sid ? `Avatar. [[psdk:${sid}]]` : "Another app's prompt" },
    endTime: null,
    createdAt: '2026-12-19T10:00:00Z',
  });
  return http
    .on('GET', CONVERSATIONS, {
      json: {
        data: [
          conversation('c1', OURS_TAVUS, `Avatar. [[psdk:${OURS_TAVUS}]]`),
          conversation('c2', 'other-app-call', 'Avatar. [[psdk:other-app-call]]'),
          conversation('c3', `ps_${'3'.repeat(26)}`, 'no marker'),
        ],
        total_count: 3,
      },
    })
    .on('GET', ANAM_SESSIONS, {
      json: {
        data: [
          session('a1', OURS_ANAM, 'ixylor-persona'),
          session('a2', null, 'other-sdk'),
          session('a3', OURS_ANAM, 'other-sdk'),
        ],
        meta: { next: null, lastPage: 1 },
      },
    })
    .on('GET', `${ANAM_SESSIONS}/concurrency`, { json: { active: 5 } })
    .on('POST', /\/(end|stop)$/, {});
}

const stopsOf = (t: Terminal): string[] => t.http.to('POST', /./).map(({ url }) => url);
const OUR_STOPS = [`${ANAM_SESSIONS}/a1/stop`, `${CONVERSATIONS}/c1/end`];

describe('open calls', () => {
  const both = { ANAM_API_KEY: 'key', TAVUS_API_KEY: 'key' };
  const accounts = (changes: Partial<Io> = {}): Terminal => {
    const t = new Terminal({ ...both }, changes);
    mockAccounts(t.http);
    return t;
  };

  it('are counted by status, those of other apps only in the account figure', async () => {
    const t = accounts();
    expect(await t.run('status')).toBe(0);
    expect(t.out).toEqual([
      'Ours - Anam active: 1; Tavus active: 1',
      'Anam account-wide active (all apps): 5',
    ]);
  });

  it.each([false, true])(
    'are listed without stopping any; incomplete: %s',
    async (isIncomplete) => {
      const t = accounts();
      if (isIncomplete) t.http.on('GET', ANAM_SESSIONS, { status: 500 });
      expect(await t.run('list')).toBe(isIncomplete ? 2 : 0);
      expect(t.stdout).toContain(`  tavus c1 (${OURS_TAVUS})`);
      expect(t.stdout.includes('  anam a1 ')).toBe(!isIncomplete);
      expect(t.stdout).toContain(`SDK sessions open: ${isIncomplete ? 1 : 2}`);
      expect(t.stdout.includes('INCOMPLETE')).toBe(isIncomplete);
      expect(stopsOf(t)).toEqual([]);
    },
  );

  it('are still listed when a listing breaks off', async () => {
    const t = accounts();
    t.http
      .on('GET', ANAM_SESSIONS, { json: { data: [] } })
      .on('GET', `${ANAM_SESSIONS}/concurrency`, { status: 500 });
    expect(await t.run('status')).toBe(2);
    expect(t.stdout).toContain('INCOMPLETE - Incomplete Anam listing failed');
    expect(t.stdout).toContain('INCOMPLETE - anam account count: HttpStatusError failed');
  });

  it('are not ended by kill-all when nobody can confirm it', async () => {
    const t = accounts();
    expect(await t.run('kill-all')).toBe(1);
    expect(t.stdout).toContain('SDK sessions open: 2');
    expect(t.stderr).toContain('--yes');
    expect(stopsOf(t)).toEqual([]);
  });

  it.each(['y', ' YES ', 'n', '', null])('are ended after the answer %j', async (answer) => {
    const t = accounts({ isInteractive: () => true });
    t.answer = answer;
    const isAccepted = answer === 'y' || answer === ' YES ';
    expect(await t.run('kill-all')).toBe(isAccepted ? 0 : 1);
    expect(t.questions).toEqual(['End 2 session(s)? [y/N] ']);
    expect(stopsOf(t)).toEqual(isAccepted ? OUR_STOPS : []);
    expect(t.out.at(-1)).toBe(isAccepted ? 'Ended: 2; failed: 0' : 'Aborted.');
  });

  it('are ended without a question by kill-all --yes, only those of the SDK', async () => {
    const t = accounts({ isInteractive: () => true });
    expect(await t.run('kill-all', '--yes')).toBe(0);
    expect(t.questions).toEqual([]);
    expect(stopsOf(t)).toEqual(OUR_STOPS);
  });

  it.each([false, true])(
    'need no question when there are none; incomplete: %s',
    async (isIncomplete) => {
      const t = new Terminal({ TAVUS_API_KEY: 'key' }, { isInteractive: () => true });
      t.http.on('GET', CONVERSATIONS, {
        status: isIncomplete ? 500 : 200,
        json: { data: [], total_count: 0 },
      });
      expect(await t.run('kill-all')).toBe(isIncomplete ? 2 : 0);
      expect(t.questions).toEqual([]);
      expect(t.stdout).toContain('SDK sessions open: 0');
    },
  );

  it('that cannot be ended give the exit code 2', async () => {
    const t = accounts();
    t.http.on('POST', `${CONVERSATIONS}/c1/end`, { status: 500 });
    expect(await t.run('kill-all', '--yes')).toBe(2);
    expect(t.stdout).toContain('  failed to end c1: HttpStatusError');
    expect(t.stdout).toContain('Ended: 1; failed: 1');
  });

  it.each([['status'], ['list'], ['kill-all', '--yes']])(
    'cannot be read without keys: %s',
    async (...argv) => {
      const t = new Terminal();
      expect(await t.run(...argv)).toBe(2);
      expect(t.out).toEqual([
        'Anam: skipped (ANAM_API_KEY not set)',
        'Tavus: skipped (TAVUS_API_KEY not set)',
      ]);
      expect(t.stderr).toContain('No provider API keys');
      const one = new Terminal({ TAVUS_API_KEY: 'key' });
      one.http.on('GET', CONVERSATIONS, { json: { data: [], total_count: 0 } });
      expect(await one.run(...argv)).toBe(0);
      expect(one.stdout).toContain('Anam: skipped (ANAM_API_KEY not set)');
    },
  );
});

describe('command line', () => {
  it('writes the contracts', async () => {
    const target = join(folder(), 'schemas');
    expect(await new Terminal().run('export-contracts', target)).toBe(0);
    expect(readdirSync(target)).toContain('session-grant.json');
  });

  it.each([['--help'], ['setup', '-h'], ['list', '--help']])(
    'shows help for %j',
    async (...argv) => {
      const t = new Terminal();
      expect(await t.run(...argv)).toBe(0);
      expect(t.stdout).toContain('kill-all');
    },
  );

  it.each([
    [[], /command is required/],
    [['toString'], /unknown command/],
    [['status', '--yes'], /yes/],
    [['status', 'extra'], /unexpected argument 'extra'/],
    [['export-contracts'], /needs a directory/],
    [['export-contracts', 'a', 'b'], /unexpected argument 'b'/],
    [['setup'], /--public-base-url/],
  ])('explains the mistake in %j', async (argv, message) => {
    const t = new Terminal();
    expect(await t.run(...argv)).toBe(2);
    expect(t.stderr).toMatch(message);
  });

  it.each(['before', 'after'])('reads an environment file named %s the command', async (place) => {
    const file = join(folder(), 'custom.env');
    writeFileSync(file, 'TAVUS_API_KEY=from-file\n');
    const t = new Terminal();
    t.http.on('GET', CONVERSATIONS, { json: { data: [], total_count: 0 } });
    const argv = place === 'before' ? ['--env-file', file, 'list'] : ['list', '--env-file', file];
    expect(await main(argv, t.io)).toBe(0);
    expect(t.http.calls[0]?.headers.get('x-api-key')).toBe('from-file');
  });

  it('reads .env in the current folder when there is one', async () => {
    const [path, before] = [folder(), process.cwd()];
    const t = new Terminal();
    t.http.on('GET', CONVERSATIONS, { json: { data: [], total_count: 0 } });
    process.chdir(path);
    try {
      expect(await main(['list'], t.io)).toBe(2);
      writeFileSync('.env', 'TAVUS_API_KEY=key');
      expect(await main(['list'], t.io)).toBe(0);
    } finally {
      process.chdir(before);
    }
  });

  it('refuses a named file that is missing or broken', async () => {
    const t = new Terminal();
    expect(await main(['--env-file', join(folder(), 'missing.env'), 'status'], t.io)).toBe(2);
    expect(t.stderr).toContain('missing.env');
    const file = join(folder(), 'broken.env');
    writeFileSync(file, 'GOOD=1\nsecret-without-name\n');
    expect(await main(['--env-file', file, 'status'], t.io)).toBe(2);
    expect(t.stderr).toContain('broken.env:2: expected KEY=VALUE');
    expect(t.stderr).not.toContain('secret-without-name');
  });
});

it('reads an environment file, but never over what is set', () => {
  const file = join(folder(), 'a.env');
  writeFileSync(
    file,
    "\ufeff# comment\r\nANAM_API_KEY = 'value#inside' # comment\r\nTAVUS_API_KEY=from-file\n" +
      '\nexport PERSONA_BRAIN_SECRET="two words"\nURL=https://host#part # comment\nEMPTY=\nNOTE= # only\n',
  );
  const env: Record<string, string | undefined> = { TAVUS_API_KEY: 'existing' };
  loadEnvFile(file, env);
  expect(env).toEqual({
    ANAM_API_KEY: 'value#inside',
    TAVUS_API_KEY: 'existing',
    PERSONA_BRAIN_SECRET: 'two words',
    URL: 'https://host#part',
    EMPTY: '',
    NOTE: '',
  });
  writeFileSync(file, 'A="open\n');
  expect(() => {
    loadEnvFile(file, {});
  }).toThrow(/:1: invalid quoted value/);
});

it('works on the real terminal', async () => {
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const error = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  processIo.out('a');
  processIo.err('b');
  expect([write.mock.calls[0]?.[0], error.mock.calls[0]?.[0]]).toEqual(['a\n', 'b\n']);
  write.mockRestore();
  error.mockRestore();
  await processIo.resolveHost('localhost');
  await processIo.sleep(1);
  expect(processIo.now()).toBeGreaterThan(0);
  expect(Boolean(processIo.isInteractive())).toBe(Boolean(process.stdin.isTTY));
  await expect(processIo.fetch('https://example.com', {})).rejects.toThrow('Unexpected request');
});
