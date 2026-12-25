/** Counterpart of `test_preflight.py`: checks before a call, with the providers' APIs mocked. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  buildPersona,
  InMemoryStore,
  PersonaConfigError,
  PersonaServer,
  SessionStartError,
  type AnamSettings,
  type BuildPersonaOptions,
  type CreateSessionOptions,
  type Persona,
  type TavusSettings,
} from '../src/index';
import { makeMarker } from '../src/marker';
import { attemptKey } from '../src/models';
import { TavusAdapter } from '../src/providers/tavus';
import { PalCacheError } from '../src/store';
import {
  ANAM_ID,
  Gate,
  Logs,
  never,
  readError,
  sayOk,
  send,
  settle,
  spoken,
  until,
  type Data,
  type MockHttp,
} from './kit';
import {
  ANAM,
  ANAM_TOKEN,
  CONVERSATIONS,
  DEPLOYMENT,
  draft,
  live,
  OUR_PAL,
  OWN_VOICE,
  PALS,
  providers,
  TAVUS,
  TAVUS_FIRST,
} from './live-kit';

const FACE = `${TAVUS}/replicas/face`;
const AVATAR = `${ANAM}/avatars/avatar`;

/** The error a start or check ends with. */
async function errorOf(work: Promise<unknown>): Promise<SessionStartError> {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SessionStartError);
  return error as SessionStartError;
}
const codeOf = async (work: Promise<unknown>): Promise<string> => (await errorOf(work)).code;
const personaConfig = (http: MockHttp): Data =>
  (http.to('POST', ANAM_TOKEN).at(-1)?.body as Data).personaConfig as Data;
const paid = (http: MockHttp): number =>
  http.to('POST', ANAM_TOKEN).length + http.to('POST', CONVERSATIONS).length;

describe('an id the provider refuses', () => {
  const kinds = [
    ['anam', AVATAR, 'avatar'],
    ['tavus', FACE, 'face'],
  ] as const;
  const cases = kinds.flatMap(([provider, url, kind]) =>
    [
      [401, 'unauthorized'],
      [403, 'unauthorized'],
      [404, `${kind}_not_found`],
      [422, `${kind}_invalid`],
    ].flatMap(([status, suffix]) =>
      [{}, TAVUS_FIRST].map((order) => [url, Number(status), `${provider}_${suffix ?? ''}`, order]),
    ),
  ) as [string, number, string, BuildPersonaOptions][];

  it.each(cases)('is an error for either provider: %s %i', async (url, status, code, order) => {
    const { server, http } = await live();
    http.on('GET', url, { status, json: { message: 'private provider value' } });
    const error = await errorOf(server.createSession(draft(order)));
    expect([error.code, error.httpStatus]).toEqual([code, 422]);
    expect(JSON.stringify(error)).not.toContain('private provider value');
    expect(paid(http)).toBe(0);
  });

  it('is an error of the fallback too', async () => {
    const { server, http } = await live();
    http.on('GET', FACE, { status: 400 });
    expect(await errorOf(server.createSession(draft()))).toMatchObject({
      code: 'tavus_face_not_found',
      provider: 'tavus',
      field: 'providers.tavus.face_id',
      httpStatus: 422,
    });
    expect(paid(http)).toBe(0);
  });

  it('counts more than an outage of the first provider', async () => {
    const { server, http } = await live();
    http.on('GET', AVATAR, { status: 503 }).on('GET', `${PALS}/default`, { status: 404 });
    const error = await errorOf(server.validatePersona(draft()));
    expect([error.code, error.httpStatus]).toEqual(['tavus_pal_not_found', 422]);
  });

  it.each<[string, number, Data, string, number]>([
    [`${ANAM}/voices/voice`, 404, {}, 'anam_voice_not_found', 422],
    [`${ANAM}/llms/llm`, 404, {}, 'anam_llm_not_found', 422],
    [FACE, 200, { status: 'training' }, 'tavus_face_not_ready', 422],
    [FACE, 200, {}, 'preflight_unavailable', 503],
    [AVATAR, 503, { message: 'private' }, 'preflight_unavailable', 503],
    [CONVERSATIONS, 422, {}, 'tavus_combination_invalid', 422],
    [CONVERSATIONS, 401, {}, 'tavus_unauthorized', 422],
    [CONVERSATIONS, 403, {}, 'tavus_unauthorized', 422],
  ])('has its own code: %s %i %j', async (url, status, json, code, httpStatus) => {
    const { server, http } = await live();
    http.on(url === CONVERSATIONS ? 'POST' : 'GET', url, { status, json });
    const order = code === 'preflight_unavailable' && url === FACE ? TAVUS_FIRST : {};
    const error = await errorOf(server.validatePersona(draft(order), 'strict'));
    expect([error.code, error.httpStatus]).toEqual([code, httpStatus]);
    expect(error.message).not.toContain('private');
  });
});

describe('an outage', () => {
  it.each([408, 429, 500, 503])('leaves out only the fallback (%i)', async (status) => {
    for (const order of [{}, TAVUS_FIRST]) {
      const { server, http, logs } = await live();
      const [primary, fallback] = order === TAVUS_FIRST ? ['tavus', 'anam'] : ['anam', 'tavus'];
      http.on('GET', fallback === 'anam' ? AVATAR : FACE, { status });
      const persona = draft(order);
      expect(await server.validatePersona(persona)).toMatchObject({
        ok: true,
        providers: [primary],
        warnings: [{ provider: fallback, code: 'preflight_unavailable' }],
      });
      expect(await server.createSession(persona)).toMatchObject({
        provider: primary,
        remaining: [],
      });
      expect(persona.failover.order).toEqual([primary, fallback]);
      expect(logs.first('preflight.fallback_skipped').fields).toMatchObject({
        provider: fallback,
        error_class: 'HttpStatusError',
      });
    }
  });

  it('comes after an error that can be known without asking', async () => {
    const { server, http } = await live();
    http.on('GET', FACE, { status: 503 });
    const tts = { ...OWN_VOICE.tts, apiKeyEnv: 'IXYLOR_TEST_MISSING_KEY' };
    const before = http.calls.length;
    const error = await errorOf(server.createSession(draft({ tavus: { faceId: 'face', tts } })));
    expect(error).toBeInstanceOf(PersonaConfigError);
    expect(error.field).toBe('providers.tavus.tts.api_key_env');
    expect(http.calls).toHaveLength(before);
  });

  it('turns an optional camera off when it takes Tavus away', async () => {
    const { server, http } = await live();
    http.on('GET', FACE, { status: 503 });
    const persona = draft({
      camera: 'optional',
      tavus: { faceId: 'face', perception: 'raven-2' },
    });
    expect((await server.validatePersona(persona)).camera).toBe('off');
    const grant = await server.createSession(persona);
    expect(grant.clientConfig).toMatchObject({ camera: 'off', cameraToProvider: false });
    expect(persona.input.camera).toBe('optional');
  });

  it('needs no brain when only a hosted provider is left', async () => {
    const probed = vi.fn(sayOk);
    for (const check of ['ids', 'strict'] as const) {
      const { server, http } = await live({ brains: { custom: probed } });
      http.on('GET', FACE, { status: 503 });
      const persona = draft({
        anam: { personaId: 'saved', brain: 'provider' },
        providers: null,
      });
      expect(await server.validatePersona(persona, check)).toMatchObject({
        providers: ['anam'],
        primaryLlm: null,
      });
    }
    expect(probed).not.toHaveBeenCalled();
  });
});

describe('what is remembered', () => {
  it('asks for each id once', async () => {
    const { server, http } = await live();
    const persona = draft();
    expect((await server.validatePersona(persona)).providers).toEqual(['anam', 'tavus']);
    const grant = await server.createSession(persona, { metadata: { private: 'data' } });
    expect(grant).toMatchObject({ provider: 'anam', remaining: ['tavus'] });
    expect(JSON.stringify(grant)).not.toContain('Private prompt');
    expect(personaConfig(http).languageCode).toBe('en');
    const lookups = http.calls.filter(({ url }) => /avatars|voices|llms|replicas|pals/.test(url));
    expect(lookups).toHaveLength(5);
  });

  it('is asked again after ten minutes', async () => {
    const { server, http, clock } = await live();
    await server.validatePersona(draft());
    http.on('GET', AVATAR, { status: 404 });
    clock.advance(599);
    await server.validatePersona(draft());
    clock.advance(1);
    expect(await codeOf(server.validatePersona(draft()))).toBe('anam_avatar_not_found');
  });
});

describe('the strict check', () => {
  it('makes a free Tavus test before the first paid request', async () => {
    const { server, http } = await live();
    await server.createSession(draft({ language: 'es' }), { check: 'strict' });
    const posts = http.calls.filter(({ method }) => method === 'POST');
    expect(posts.map(({ url }) => url)).toEqual([CONVERSATIONS, ANAM_TOKEN]);
    expect(posts[0]?.body).toMatchObject({ test_mode: true, face_id: 'face', pal_id: 'default' });
  });

  it('checks the PAL made for the own voice', async () => {
    const { server, http } = await live();
    await server.validatePersona(draft({ tavus: OWN_VOICE }), 'strict');
    expect(http.to('POST', PALS)[0]?.body).toMatchObject({
      layers: { tts: { external_voice_id: 'custom' } },
    });
    expect(http.to('POST', CONVERSATIONS)[0]?.body).toEqual({
      face_id: 'face',
      pal_id: 'runtime',
      test_mode: true,
    });
  });

  it('asks only the first model, for one word, and remembers that it works', async () => {
    const [asked, closed]: [string[], boolean[]] = [[], []];
    const fallback = vi.fn(sayOk);
    const { server, clock } = await live({
      brains: {
        async *first(ctx) {
          asked.push(`${ctx.persona.prompt} ${ctx.messages.at(-1)?.content ?? ''}`);
          try {
            yield 'OK';
          } finally {
            closed.push(true);
          }
        },
        second: fallback,
      },
    });
    for (let i = 0; i < 2; i += 1)
      expect((await server.validatePersona(draft(), 'strict')).primaryLlm).toBe('first');
    expect(asked).toEqual(['Respond with one word. Reply only with OK.']);
    expect(closed).toEqual([true]);
    clock.advance(180);
    await server.validatePersona(draft(), 'strict');
    expect(asked).toHaveLength(2);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('fails when the first model says nothing', async () => {
    const { server } = await live({
      brains: { first: async function* () {}, second: sayOk },
    });
    expect(await errorOf(server.validatePersona(draft(), 'strict'))).toMatchObject({
      code: 'brain_unavailable',
      httpStatus: 503,
      details: [{ llm: 'first' }],
    });
  });
});

describe('the brain of a persona', () => {
  const withOrder = (name: string): Persona => ({
    ...draft(),
    brain: { order: [name], exhaustedLine: null },
  });

  it('must be one the server has', async () => {
    const { server } = await live({ brains: { first: sayOk } });
    const persona = withOrder('other');
    expect(await errorOf(server.validatePersona(persona))).toMatchObject({
      code: 'brain_unavailable',
      details: [{ llm: 'other' }],
    });
  });

  it('must still have its key', async () => {
    const env: Record<string, string> = { ...ENV, ANTHROPIC_API_KEY: 'key' };
    const http = providers();
    const server = PersonaServer.fromEnv(
      { fetch: http.fetch, brainOrder: ['anthropic'], logger: new Logs() },
      env,
    );
    expect((await server.validatePersona(draft())).primaryLlm).toBe('anthropic');
    env.ANTHROPIC_API_KEY = '   ';
    expect(await errorOf(server.validatePersona(draft()))).toMatchObject({
      code: 'brain_unavailable',
      details: [{ llm: 'anthropic' }],
    });
  });

  it('is loaded from an order also for a server of hosted models', async () => {
    const env = {
      ...ENV,
      PERSONA_BRAIN_MODE: 'provider',
      PERSONA_BRAIN_ORDER: 'anthropic',
      ANTHROPIC_API_KEY: 'key',
    };
    const server = PersonaServer.fromEnv({ fetch: providers().fetch, logger: new Logs() }, env);
    const anam = { avatarId: 'avatar', voiceId: 'voice', brain: 'sdk' } as const;
    const persona = buildPersona({ prompt: 'prompt', anam });
    expect((await server.validatePersona(persona)).primaryLlm).toBe('anthropic');
  });

  it('may have an own function without a prompt', async () => {
    const { server } = await live();
    const persona = buildPersona({ anam: { avatarId: 'avatar', voiceId: 'voice' } });
    server.setPersona(persona);
    expect((await server.createSession(persona)).provider).toBe('anam');
  });

  it('cannot fill an error with a long name', async () => {
    const { server } = await live({ brain: sayOk });
    const persona = withOrder('a'.repeat(20_000));
    const error = await errorOf(server.validatePersona(persona));
    expect(JSON.stringify(error).length).toBeLessThan(1024);
  });
});

const ENV = {
  PERSONA_PUBLIC_BASE_URL: 'https://host',
  PERSONA_BRAIN_SECRET: 's',
  PERSONA_TAVUS_CALLBACK_SECRET: 'callback',
  ANAM_API_KEY: 'key',
  ANAM_LLM_ID: 'llm',
  TAVUS_API_KEY: 'key',
  TAVUS_PAL_ID: 'default',
};

describe('resources of another deployment', () => {
  it.each([
    [`${ANAM}/llms/llm`, 'anam_llm_foreign', null],
    [`${PALS}/default`, 'tavus_pal_foreign', null],
    [`${PALS}/explicit`, 'tavus_pal_foreign', 'explicit'],
  ])('are refused before anything is paid: %s', async (url, code, palId) => {
    const { server, http } = await live();
    http.on('GET', url, { json: { owner: 'other-app' } });
    const persona = draft({ ...TAVUS_FIRST, tavus: { faceId: 'face', palId } });
    expect(await codeOf(server.createSession(persona))).toBe(code);
    server.setPersona(persona);
    const answer = await send(server, 'POST', '/sessions', { json: { persona: persona.name } });
    expect([answer.status, answer.body.error]).toEqual([422, code]);
    expect(paid(http)).toBe(0);
  });

  it('are refused when only one of the addresses is ours', async () => {
    const { server, http } = await live();
    const urls = [{ url: 'https://host/persona/brain' }, { url: 'https://other/brain' }];
    http.on('GET', `${ANAM}/llms/llm`, { json: { urls } });
    expect(await codeOf(server.validatePersona(draft()))).toBe('anam_llm_foreign');
  });

  it('are found also in the cache of made PALs', async () => {
    const store = new InMemoryStore();
    const { server, http } = await live({ store });
    const adapter = server.calls.core.adapters.get('tavus');
    const persona = draft({ ...TAVUS_FIRST, tavus: OWN_VOICE });
    if (!(adapter instanceof TavusAdapter) || !persona.providers.tavus) throw new Error('setup');
    const { digest, name } = adapter.runtimeBody(persona.providers.tavus);
    await store.saveTavusPal(digest, 'changed');
    const llm = { base_url: 'https://host/other/brain/v1', model: 'ixylor-persona-brain' };
    http.on('GET', `${PALS}/changed`, { json: { pal_name: name, layers: { llm } } });
    for (let i = 0; i < 2; i += 1)
      expect(await codeOf(server.createSession(persona))).toBe('tavus_pal_foreign');
    expect(http.to('GET', `${PALS}/changed`)).toHaveLength(2);
    expect(paid(http)).toBe(0);
  });
});

describe('models at the providers', () => {
  const label = (http: MockHttp): Data => http.to('POST', ANAM_TOKEN).at(-1)?.body as Data;

  it.each([true, false])('answer for Anam; saved persona: %s', async (isSaved) => {
    const http = providers();
    const resource = `${ANAM}/${isSaved ? 'personas/saved' : 'llms/hosted'}`;
    http.on('GET', resource, { status: 404 });
    const server = new PersonaServer({
      brainMode: 'provider',
      anamApiKey: 'key',
      fetch: http.fetch,
      logger: new Logs(),
    });
    await server.start();
    const anam: AnamSettings = isSaved
      ? { personaId: 'saved' }
      : { avatarId: 'avatar', voiceId: 'voice', llmId: 'hosted' };
    const persona = buildPersona({
      brain: 'provider',
      prompt: isSaved ? null : 'Customer prompt',
      anam,
    });
    expect(await codeOf(server.createSession(persona))).toBe(
      isSaved ? 'anam_persona_not_found' : 'anam_llm_not_found',
    );
    expect(paid(http)).toBe(0);
    http.on('GET', resource, { json: {} });
    expect((await server.validatePersona(persona, 'strict')).primaryLlm).toBeNull();
    const grant = await server.createSession(persona);
    const config = personaConfig(http);
    expect(config.maxSessionLengthSeconds).toBe(900);
    if (isSaved) {
      expect(config.personaId).toBe('saved');
      for (const key of ['systemPrompt', 'avatarId', 'voiceId', 'llmId'])
        expect(config).not.toHaveProperty(key);
    } else expect(config).toMatchObject({ llmId: 'hosted', systemPrompt: 'Customer prompt' });
    // Anam repeats the label of the token in the record of the call.
    http
      .on('GET', `${ANAM}/sessions/${ANAM_ID}`, {
        json: { clientLabel: label(http).clientLabel, personaConfig: config },
      })
      .on('POST', `${ANAM}/sessions/${ANAM_ID}/stop`, {})
      .on('GET', `${ANAM}/sessions/${ANAM_ID}/transcript`, { status: 410 });
    const bound = await send(server, 'POST', `/sessions/${grant.sessionId}/provider-session`, {
      json: { provider: 'anam', provider_session_id: ANAM_ID },
      token: grant.clientToken,
    });
    expect(bound.status).toBe(200);
    await server.stop();
    expect(http.to('POST', `${ANAM}/sessions/${ANAM_ID}/stop`)).toHaveLength(1);
    expect(new Set(http.calls.map(({ method }) => method))).toEqual(new Set(['GET', 'POST']));
  });

  it('may have the look, voice and prompt of a saved persona replaced', async () => {
    const { server, http } = await live();
    await server.createSession(
      draft({
        prompt: 'Not sent to a saved persona',
        greeting: 'Welcome',
        providers: ['anam'],
        anam: {
          brain: 'provider',
          personaId: 'saved',
          avatarId: 'custom-avatar',
          voiceId: 'custom-voice',
          promptOverride: 'An override',
        },
      }),
    );
    expect(personaConfig(http)).toMatchObject({
      personaId: 'saved',
      avatarId: 'custom-avatar',
      voiceId: 'custom-voice',
      systemPrompt: 'An override',
      initialMessage: 'Welcome',
    });
    for (const id of ['personas/saved', 'avatars/custom-avatar', 'voices/custom-voice'])
      expect(http.to('GET', `${ANAM}/${id}`)).toHaveLength(1);
  });

  it('get the prompt override instead of the prompt', async () => {
    const { server, http } = await live();
    http.on('GET', `${ANAM}/llms/hosted`, { json: {} });
    const anam: AnamSettings = {
      avatarId: 'avatar',
      voiceId: 'voice',
      llmId: 'hosted',
      brain: 'provider',
      promptOverride: 'Hosted instructions',
    };
    const grant = await server.createSession(draft({ providers: ['anam'], anam }));
    expect(grant.clientConfig.brainMode).toBe('provider');
    expect(personaConfig(http).systemPrompt).toBe('Hosted instructions');
  });

  it.each([true, false])(
    'keep the own greeting of a saved persona for a first attempt; Tavus first: %s',
    async (isTavusFirst) => {
      const { server, http, failover } = await live();
      const persona = draft({
        ...(isTavusFirst ? TAVUS_FIRST : {}),
        anam: { personaId: 'saved', brain: 'provider' },
      });
      const grant = await server.createSession(persona);
      expect(grant.clientConfig.brainMode).toBe(isTavusFirst ? 'sdk' : 'provider');
      if (isTavusFirst) {
        const answer = await failover(grant, 'tavus');
        expect(answer.body.client_config).toMatchObject({
          brain_mode: 'provider',
          greeting: false,
        });
      }
      expect(personaConfig(http)).not.toHaveProperty('systemPrompt');
      expect(personaConfig(http).skipGreeting).toBe(isTavusFirst ? true : undefined);
    },
  );

  it('answer for Tavus without a callback or a brain', async () => {
    const http = providers().on('GET', `${PALS}/hosted`, { status: 404 });
    const server = new PersonaServer({
      brainMode: 'provider',
      tavusApiKey: 'key',
      fetch: http.fetch,
      logger: new Logs(),
    });
    await server.start();
    const persona = buildPersona({ tavus: { faceId: 'face', palId: 'hosted' } });
    expect(await codeOf(server.createSession(persona))).toBe('tavus_pal_not_found');
    http.on('GET', `${PALS}/hosted`, { json: { system_prompt: 'customer prompt' } });
    const { sessionId } = await server.createSession(persona);
    const session = await server.store.get(sessionId);
    expect(http.to('POST', CONVERSATIONS).at(-1)?.body).toEqual({
      pal_id: 'hosted',
      face_id: 'face',
      conversation_name: sessionId,
      // It writes the replies itself: only the marker, no placeholder.
      conversational_context: makeMarker(sessionId, session && attemptKey(session)),
      require_auth: true,
      max_participants: 2,
      properties: {
        max_call_duration: 900,
        participant_left_timeout: 0,
        participant_absent_timeout: 60,
      },
    });
    await server.stop();
    expect(http.to('POST', `${CONVERSATIONS}/c1/end`)).toHaveLength(1);
  });

  it('take turns with the brain of the server', async () => {
    const asked: string[] = [];
    const { server, http, failover } = await live({
      async *brain({ provider }) {
        asked.push(provider);
        yield 'SDK reply';
      },
    });
    http.on('GET', `${ANAM}/llms/hosted`, { json: {} });
    const grant = await server.createSession(
      draft({
        brain: 'provider',
        providers: null,
        anam: { avatarId: 'avatar', voiceId: 'voice', llmId: 'hosted' },
        tavus: { faceId: 'face', brain: 'sdk' },
      }),
    );
    expect(grant).toMatchObject({ provider: 'anam', remaining: ['tavus'] });
    const ask = async (): Promise<ReturnType<typeof send>> => {
      const session = await server.store.get(grant.sessionId);
      return send(server, 'POST', '/brain/v1/chat/completions', {
        token: DEPLOYMENT.brainSecret,
        json: {
          stream: true,
          messages: [
            {
              role: 'system',
              content: makeMarker(grant.sessionId, session && attemptKey(session)),
            },
            { role: 'user', content: 'Hello' },
          ],
        },
      });
    };
    expect((await ask()).status).toBe(403);
    expect((await failover(grant, 'anam')).status).toBe(200);
    expect(spoken(await ask())).toBe('SDK reply');
    expect(asked).toEqual(['tavus']);
  });

  it.each<[string, AnamSettings | null, TavusSettings | null, string | null]>([
    ['providers.anam.llm_id', { avatarId: 'a', voiceId: 'v' }, null, 'prompt'],
    ['prompt', { avatarId: 'a', voiceId: 'v', llmId: 'llm' }, null, null],
    ['providers.tavus.pal_id', null, { faceId: 'face' }, null],
  ])('need %s', async (field, anam, tavus, prompt) => {
    const { server } = await live({ brainMode: 'provider' });
    const checking = server.validatePersona(buildPersona({ anam, tavus, prompt }), 'none');
    expect(await errorOf(checking)).toMatchObject({ code: 'invalid_persona', field });
  });

  it('are the only ones with a prompt override', async () => {
    const { server } = await live();
    const anam = { avatarId: 'avatar', voiceId: 'voice', promptOverride: 'hosted' };
    const persona = buildPersona({ prompt: 'prompt', anam });
    expect((await errorOf(server.validatePersona(persona, 'none'))).field).toBe(
      'providers.anam.prompt_override',
    );
  });
});

describe('the camera', () => {
  it.each(
    (['sdk', 'provider'] as const).flatMap((brain) =>
      (['off', 'raven-1', 'raven-2'] as const).flatMap((perception) =>
        (['ids', 'strict', 'none'] as const).map((check) => [brain, perception, check] as const),
      ),
    ),
  )('needs a PAL that sees: %s, %s, %s', async (brain, perception, check) => {
    const { server, http } = await live();
    const layers = { ...OUR_PAL.layers, perception: { perception_model: perception } };
    http.on('GET', `${PALS}/camera`, { json: { layers } });
    const persona = buildPersona({
      brain,
      prompt: 'prompt',
      cameraToProvider: true,
      tavus: { faceId: 'face', palId: 'camera' },
    });
    const checking = server.validatePersona(persona, check);
    if (perception === 'off' && check !== 'none')
      expect(await codeOf(checking)).toBe('tavus_pal_camera_unavailable');
    else expect(await checking).toMatchObject({ providers: ['tavus'], camera: 'optional' });
    // `none` trusts the persona and asks nobody.
    expect(http.to('GET', `${PALS}/camera`)).toHaveLength(check === 'none' ? 0 : 1);
  });

  it.each([
    [null, false, 'off'],
    [null, true, 'optional'],
    ['optional', false, 'optional'],
    ['required', false, 'required'],
    ['required', true, 'required'],
  ] as const)('is in the grant: %s with the old flag %s', async (camera, alias, expected) => {
    const { server } = await live();
    const persona = draft({
      camera,
      cameraToProvider: alias,
      providers: ['tavus'],
      tavus: { faceId: 'face', perception: 'raven-2' },
    });
    expect((await server.validatePersona(persona)).camera).toBe(expected);
    expect((await server.createSession(persona)).clientConfig).toMatchObject({
      camera: expected,
      cameraToProvider: expected !== 'off',
      brainMode: 'sdk',
    });
  });

  it.each<[BuildPersonaOptions, string]>([
    [{ camera: 'required' }, 'camera'],
    [{ camera: 'off', cameraToProvider: true, providers: ['tavus'] }, 'input.camera'],
  ])('has rules %j', (options, field) => {
    const tavus = { faceId: 'face', perception: 'raven-2' } as const;
    expect(() => draft({ tavus, ...options })).toThrow(expect.objectContaining({ field }));
  });
});

describe('settings made in code', () => {
  it.each<[BuildPersonaOptions, string]>([
    [{ providers: ['tavus'], tavus: null }, 'providers.tavus'],
    [{ anam: { avatarId: '', voiceId: 'voice' } }, 'providers.anam.avatar_id'],
    [
      { tavus: { faceId: 'face', tts: { engine: 'cartesia', externalVoiceId: '' } } },
      'providers.tavus.tts.external_voice_id',
    ],
  ])('name the wrong field and never the input: %j', (options, field) => {
    try {
      draft(options);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PersonaConfigError);
      expect(error).toMatchObject({ code: 'invalid_persona', field });
      expect(JSON.stringify(error)).not.toContain('Private prompt');
    }
  });

  it.each<AnamSettings>([
    { voiceId: 'voice', extra: 'private'.repeat(20_000) } as AnamSettings,
    { personaId: 'saved', llmId: 'llm' },
  ])('give short errors (%#)', (anam) => {
    try {
      draft({ anam });
      expect.unreachable();
    } catch (error) {
      expect(JSON.stringify(error).length).toBeLessThan(512);
      expect(String(error)).not.toContain('private');
    }
  });

  it.each<Partial<TavusSettings>>([
    { tts: { engine: 'cartesia', externalVoiceId: 'voice' } },
    { perception: 'raven-2' },
    { turnTakingPatience: 'high' },
  ])('cannot change an explicit PAL: %j', (settings) => {
    expect(() => draft({ tavus: { faceId: 'face', palId: 'pal', ...settings } })).toThrow(
      expect.objectContaining({ field: 'providers.tavus.pal_id' }),
    );
  });

  it('that a file has for an explicit PAL are only warned about, once', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'persona-'));
    onTestFinished(() => {
      rmSync(folder, { recursive: true });
    });
    const file = join(folder, 'legacy.json');
    const tavus = { face_id: 'face', pal_id: 'default', perception: 'raven-2' };
    writeFileSync(
      file,
      JSON.stringify({
        name: 'legacy',
        prompt: 'prompt',
        failover: { order: ['tavus'] },
        providers: { tavus },
      }),
    );
    const { server, logs } = await live({ personas: file });
    for (let i = 0; i < 2; i += 1)
      expect((await server.validatePersona(server.personas.get('legacy') as Persona)).ok).toBe(
        true,
      );
    expect(logs.all('persona.tavus_pal_settings_ignored')).toHaveLength(1);
  });

  it('are checked again when they were changed, and copied when registered', async () => {
    const { server, http } = await live();
    const persona = draft(TAVUS_FIRST);
    const registered = server.setPersona(persona);
    registered.maxSessionSeconds = 99_999;
    const kept = server.personas.get(persona.name);
    expect(kept?.maxSessionSeconds).toBe(900);
    if (kept) kept.maxSessionSeconds = 99_999;
    const error = await errorOf(server.createSession(kept as Persona));
    const answer = await send(server, 'POST', '/sessions', { json: { persona: persona.name } });
    expect([answer.status, answer.body]).toEqual([422, error.toJSON()]);
    expect(paid(http)).toBe(0);
  });

  it('are the only thing accepted as a persona', async () => {
    const { server } = await live();
    const error = await errorOf(server.createSession('coach' as unknown as Persona));
    expect(error).toMatchObject({ code: 'invalid_persona', field: 'persona' });
  });

  it('keep public errors short', () => {
    const long = 'x'.repeat(20_000);
    const error = new SessionStartError('invalid_persona', long, {
      field: long,
      details: Array.from({ length: 20 }, () => ({ id: long })),
    });
    expect(JSON.stringify(error).length).toBeLessThan(2048);
  });
});

describe('inputs of a start', () => {
  const circular: Data = {};
  circular.self = circular;

  it.each([
    [{ private: [Infinity] }],
    [['private']],
    [{ secret: 'x'.repeat(8192) }],
    [{ private: new Date() }],
    [{ private: () => 1 }],
    [{ private: 1n }],
    [circular],
  ])('refuse metadata that is not a small JSON object (%#)', async (metadata) => {
    const { server } = await live();
    const starting = server.createSession(draft(), { metadata: metadata as Data, check: 'none' });
    const error = await errorOf(starting);
    expect(error).toMatchObject({ code: 'invalid_session_input', field: 'metadata' });
    expect(JSON.stringify(error)).not.toContain('private');
  });

  it.each([
    [{ userId: '' }, 'user_id'],
    [{ userId: ' ' }, 'user_id'],
    [{ userId: 'x'.repeat(257) }, 'user_id'],
    [{ userId: 5 }, 'user_id'],
    [{ inputMode: 'wrong' }, 'input_mode'],
    [{ check: 'wrong' }, 'check'],
  ])('name the wrong field: %j', async (options, field) => {
    const { server } = await live();
    const starting = server.createSession(draft(), options as CreateSessionOptions);
    expect((await errorOf(starting)).field).toBe(field);
  });

  it('are limited per user before anything is checked', async () => {
    const { server, http } = await live({ maxSessionsPerUser: 1 });
    await server.createSession(draft(), { check: 'none', userId: 'customer' });
    const before = http.calls.length;
    expect(await errorOf(server.createSession(draft(), { userId: 'customer' }))).toMatchObject({
      code: 'user_session_limit',
      httpStatus: 429,
    });
    expect(http.calls).toHaveLength(before);
  });
});

describe('the place of a call', () => {
  it('is free again after a check that took too long', async () => {
    const http = providers().on('GET', AVATAR, () => never);
    const { server } = await live({
      http,
      preflightTimeoutSeconds: 0.02,
      maxConcurrentSessions: 1,
    });
    expect(await codeOf(server.createSession(draft()))).toBe('preflight_unavailable');
    expect((await server.createSession(draft(), { check: 'none' })).provider).toBe('anam');
  });

  it('is kept while a paid request has no clear answer', async () => {
    for (const reply of [readError(), { text: '<html>' }]) {
      const { server, http } = await live({ maxConcurrentSessions: 1 });
      http.on('POST', CONVERSATIONS, reply);
      await errorOf(server.createSession(draft(TAVUS_FIRST)));
      expect(await server.store.listActive()).toMatchObject([
        { status: 'ended', needsCleanup: true, attempts: [{ stopState: 'pending' }] },
      ]);
      expect(await codeOf(server.createSession(draft()))).toBe('budget_exceeded');
      expect(http.to('POST', ANAM_TOKEN)).toHaveLength(0);
    }
  });

  it('is kept as long as the call runs, however long that is', async () => {
    const store = new InMemoryStore({ ttlSeconds: 60 });
    const { server, http, clock } = await live({ store, maxConcurrentSessions: 1 });
    const { sessionId } = await server.createSession(draft(TAVUS_FIRST));
    clock.advance(61);
    expect(await store.get(sessionId)).not.toBeNull();
    expect(await codeOf(server.createSession(draft(TAVUS_FIRST)))).toBe('budget_exceeded');
    expect(http.to('POST', `${CONVERSATIONS}/c1/end`)).toEqual([]);
  });

  it.each([false, true])(
    'is given back when the started call cannot be stored; failover: %s',
    async (isFailover) => {
      const { server, http, failover } = await live();
      const grant = isFailover ? await server.createSession(draft()) : null;
      const update = server.store.update.bind(server.store);
      let failures = 0;
      vi.spyOn(server.store, 'update').mockImplementation(async (session) => {
        if (failures === 0 && session.attempts.at(-1)?.providerSessionId === 'c1') {
          failures += 1;
          throw new Error('write unavailable');
        }
        await update(session);
      });
      if (grant) expect([502, 503]).toContain((await failover(grant, 'anam')).status);
      else await errorOf(server.createSession(draft(TAVUS_FIRST)));
      expect(failures).toBe(1);
      expect(http.to('POST', `${CONVERSATIONS}/c1/end`)).toHaveLength(1);
    },
  );

  it.each(['preflight', 'start'])(
    'is given back when the browser leaves in the %s',
    async (when) => {
      const { server, http, rooms } = await live();
      let isWaiting = false;
      const wait = (): Promise<never> => {
        isWaiting = true;
        return never;
      };
      if (when === 'preflight') http.on('GET', FACE, wait);
      else http.on('POST', CONVERSATIONS, wait);
      const { name } = server.setPersona(draft(TAVUS_FIRST));
      const gone = new AbortController();
      const asked = send(server, 'POST', '/sessions', {
        json: { persona: name },
        signal: gone.signal,
      });
      await until(() => isWaiting);
      gone.abort();
      expect((await asked).status).toBe(499);
      const active = await server.store.listActive();
      if (when === 'preflight') expect([active, rooms()]).toEqual([[], []]);
      else expect(active).toMatchObject([{ needsCleanup: true }]);
    },
  );
});

describe('a PAL for the own voice', () => {
  const persona = draft({ tavus: OWN_VOICE });
  const tavusFirst = draft({ ...TAVUS_FIRST, tavus: OWN_VOICE });

  it('is checked before the first provider starts', async () => {
    const { server, http } = await live();
    http.on('POST', PALS, { status: 422 });
    expect(await codeOf(server.createSession(persona))).toBe('tavus_pal_invalid');
    expect(paid(http)).toBe(0);
  });

  it.each([401, 403])('reports a refused key (%i)', async (status) => {
    const { server, http } = await live();
    http.on('POST', PALS, { status, json: { message: 'private' } });
    const error = await errorOf(server.validatePersona(persona));
    expect(error.code).toBe('tavus_unauthorized');
    expect(JSON.stringify(error)).not.toContain('private');
  });

  it('blocks a first provider that cannot make it', async () => {
    const { server, http } = await live();
    http.on('POST', PALS, { status: 503 });
    expect(await codeOf(server.createSession(tavusFirst))).toBe('preflight_unavailable');
  });

  it('is used by a failover long after it was checked', async () => {
    const { server, http, clock, failover, rooms } = await live();
    const grant = await server.createSession(persona);
    expect(rooms()).toEqual([]);
    clock.advance(660);
    expect((await failover(grant, 'anam')).status).toBe(200);
    expect(http.to('POST', PALS)).toHaveLength(1);
    expect(rooms()).toMatchObject([{ pal_id: 'runtime' }]);
  });

  it.each(['works', 'is refused', 'fails', 'is given up'])(
    'is made once for two calls at a time, and %s',
    async (outcome) => {
      for (const isCheckedFirst of [false, true]) {
        const { server, http } = await live();
        const gate = new Gate();
        let isAsked = false;
        http.on('POST', PALS, async () => {
          isAsked = true;
          await gate.opened;
          if (outcome === 'fails') return readError();
          return outcome === 'is refused' ? { status: 422 } : { json: { pal_id: 'runtime' } };
        });
        const gone = new AbortController();
        const start = async (check: 'none' | 'ids', signal?: AbortSignal): Promise<string> => {
          try {
            const { provider, remaining } = await server.createSession(
              check === 'none' ? tavusFirst : persona,
              { check, ...(signal ? { signal } : {}) },
            );
            return [provider, ...remaining].join();
          } catch (error) {
            return error instanceof SessionStartError ? error.code : (error as Error).name;
          }
        };
        const first = start(isCheckedFirst ? 'ids' : 'none', gone.signal);
        await until(() => isAsked);
        const second = start(isCheckedFirst ? 'none' : 'ids');
        await settle();
        if (outcome === 'is given up') gone.abort();
        gate.open();
        const results = [await first, await second];
        const other = isCheckedFirst ? 'tavus,anam' : 'anam,tavus';
        if (outcome === 'works') expect(results.sort()).toEqual(['anam,tavus', 'tavus,anam']);
        else if (outcome === 'is refused')
          expect(results).toEqual(['tavus_pal_invalid', 'tavus_pal_invalid']);
        // Tavus is not available: a fallback is left out, a first provider is replaced.
        else if (outcome === 'fails') expect(results).toEqual(['anam', 'anam']);
        else expect(results[1]).toBe(other);
        expect(http.to('POST', PALS)).toHaveLength(1);
      }
    },
  );

  it('is searched on although the callers gave up', async () => {
    const { server, http } = await live({ preflightTimeoutSeconds: 0.03 });
    const gate = new Gate();
    http
      .on('GET', PALS, async ({ url }) => {
        await gate.opened;
        const page = new URL(url).searchParams.get('page') ?? '';
        const data = Array.from({ length: 100 }, (_, i) => ({
          pal_name: 'shared',
          pal_id: `pal-${page}-${i}`,
        }));
        return { json: { data, total_count: 1000 } };
      })
      .on('POST', PALS, { json: { pal_id: 'new' } })
      .on('GET', `${PALS}/new`, { json: OUR_PAL });
    const starts = [server.createSession(tavusFirst), server.createSession(tavusFirst)];
    const errors = await Promise.all(starts.map(errorOf));
    expect(errors.map(({ code, httpStatus }) => [code, httpStatus])).toEqual([
      ['preflight_unavailable', 503],
      ['preflight_unavailable', 503],
    ]);
    gate.open();
    await until(() => http.to('POST', PALS).length);
    await settle();
    expect((await server.createSession(tavusFirst)).provider).toBe('tavus');
    const pages = http.to('GET', PALS).map(({ url }) => new URL(url).searchParams.get('page'));
    expect(pages).toEqual(Array.from({ length: 10 }, (_, i) => String(i + 1)));
    expect(http.to('POST', PALS)).toHaveLength(1);
  });

  it('is given up when the server stops', async () => {
    const { server, http } = await live();
    http.on('GET', PALS, () => never);
    const checking = codeOf(server.validatePersona(persona).then(() => undefined));
    await until(() => http.to('GET', PALS).length);
    await server.stop();
    // Tavus is the fallback, so the check itself passes without it.
    await expect(checking).rejects.toThrow();
  });

  it('gives its place back when the caller leaves', async () => {
    const { server, http } = await live({ maxConcurrentSessions: 1 });
    http.on('GET', PALS, () => never);
    const gone = new AbortController();
    const options = { check: 'none', signal: gone.signal } as const;
    const starting = server.createSession(tavusFirst, options);
    await until(() => http.to('GET', PALS).length);
    gone.abort();
    await expect(starting).rejects.toMatchObject({ name: /Cancelled/ });
    expect((await server.createSession(draft(), { check: 'none' })).provider).toBe('anam');
  });

  it('takes its time from the time of the browser to connect', async () => {
    const { server, http, clock } = await live();
    http.on('GET', PALS, () => {
      clock.advance(2.25);
      return { json: { data: [] } };
    });
    const grant = await server.createSession(tavusFirst, { check: 'none' });
    expect(grant.clientConfig.startTimeoutMs).toBe(12_750);
    expect(grant.maxSessionSeconds).toBe(897);
  });

  it.each([0, 1])('starts only with 15 seconds left, after a lookup of %i s', async (seconds) => {
    const { server, http, clock, failover, rooms } = await live();
    const grant = await server.createSession(persona, { check: 'none' });
    http.on('GET', PALS, () => {
      clock.advance(seconds);
      return { json: { data: [] } };
    });
    clock.advance(884.1);
    const answer = await failover(grant, 'anam');
    if (seconds) {
      expect([answer.status, (answer.body.detail as Data).error]).toEqual([
        409,
        'deadline_reached',
      ]);
      expect(rooms()).toEqual([]);
    } else {
      expect([answer.status, answer.body.max_session_seconds]).toEqual([200, 15]);
      expect(rooms()).toMatchObject([{ properties: { max_call_duration: 15 } }]);
    }
  });

  it('needs an HTTPS address', async () => {
    const { server, http } = await live({ publicBaseUrl: 'http://host' });
    const error = await errorOf(server.validatePersona(persona, 'strict'));
    expect(error.field).toBe('public_base_url');
    expect(http.to('POST', PALS)).toEqual([]);
  });

  it('needs a usable id from Tavus', async () => {
    const { server, http } = await live();
    http.on('POST', PALS, { json: { pal_id: 'sensitive-id'.repeat(2000) } });
    const error = await errorOf(server.validatePersona(tavusFirst));
    expect(error.code).toBe('preflight_unavailable');
    expect(JSON.stringify(error)).not.toContain('sensitive-id');
  });

  it.each(['loadTavusPals', 'saveTavusPal'] as const)(
    'needs its cache: %s fails',
    async (method) => {
      const store = new InMemoryStore();
      vi.spyOn(store, method).mockRejectedValue(new PalCacheError('private path'));
      const { server } = await live({ store, maxConcurrentSessions: 1 });
      const error = await errorOf(server.createSession(persona, { check: 'strict' }));
      expect(error).toMatchObject({ code: 'tavus_pal_cache_unavailable', httpStatus: 503 });
      expect(JSON.stringify(error)).not.toContain('private path');
      expect((await server.createSession(draft())).provider).toBe('anam');
    },
  );
});

it('refuses a loaded persona that is invalid', async () => {
  const persona = { ...draft(), maxSessionSeconds: 99_999 };
  const { server } = await live({ personaLoader: async () => persona });
  const answer = await send(server, 'POST', '/sessions', { json: { persona: persona.name } });
  // The browser did nothing wrong, so it is not told what is.
  expect([answer.status, answer.body.error]).toEqual([503, 'persona_unavailable']);
  expect(JSON.stringify(answer.body)).not.toContain('99');
  expect(server.personas.has(persona.name)).toBe(false);
});

it('bounds the errors of bad requests, before it looks at the token', async () => {
  const { server } = await live();
  for (const [path, json] of [
    ['', { input_mode: 'private'.repeat(5000) }],
    ['/ps_123/provider-session', { provider: 'anam', provider_session_id: 'private'.repeat(2000) }],
  ] as const) {
    const { status, text } = await send(server, 'POST', `/sessions${path}`, { json });
    expect(status).toBe(422);
    expect(text.length).toBeLessThan(512);
    expect(text).not.toContain('private');
  }
});
