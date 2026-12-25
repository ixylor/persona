/** Counterpart of `test_language.py`. */
import { describe, expect, it, vi } from 'vitest';
import {
  buildPersona,
  FallbackBrain,
  LLMError,
  loadPersonas,
  PersonaServer,
  type BuildPersonaOptions,
  type Persona,
} from '../src/index';
import { normalizeLanguage } from '../src/languages';
import { newAttempt, newSession } from '../src/models';
import { ownedTavusMark } from '../src/ownership';
import { AnamAdapter } from '../src/providers/anam';
import { TavusAdapter } from '../src/providers/tavus';
import { FakeLLM, type ScriptStep } from '../src/testing';
import { build, MockHttp, recordingBrain, sayOk, spoken, until, type Data } from './kit';

const SID = `ps_${'a'.repeat(26)}`;
const SPANISH =
  'Always speak Spanish. Every reply must be in Spanish for the whole conversation, even if ' +
  'these instructions, earlier messages or the user use another language.';
const FINAL_LINE = "Sorry, I can't answer that right now.";
const never = new Promise<never>(() => undefined);

const draft = (settings: BuildPersonaOptions = {}): Persona =>
  buildPersona({
    prompt: 'Coach.',
    anam: { avatarId: 'a', voiceId: 'v' },
    tavus: { faceId: 'f' },
    ...settings,
  });

const greeter = (settings: BuildPersonaOptions = {}): Persona[] => [
  draft({ name: 'coach', greeting: 'Hello!', providers: ['anam', 'tavus'], ...settings }),
];

function anamConfig(persona: Persona, earlierAttempts = 0): Data {
  const attempts = Array.from({ length: earlierAttempts }, () => ({
    ...newAttempt('tavus', new Date()),
    created: true,
  }));
  const session = newSession({ id: SID, persona, provider: 'anam', attempts });
  const adapter = new AnamAdapter({ apiKey: 'k', llmId: 'llm' });
  return adapter.tokenBody(session, persona).personaConfig as Data;
}

function tavusBody(persona: Persona): Data {
  const attempts = [{ ...newAttempt('tavus', new Date()), key: 'a'.repeat(12) }];
  const session = newSession({ id: SID, persona, provider: 'tavus', attempts });
  const adapter = new TavusAdapter({ apiKey: 'k', publicBaseUrl: 'https://host' });
  return adapter.conversationBody(session, persona, 'pal');
}

describe('validation', () => {
  it.each([
    ['es', 'es'],
    [' ES ', 'es'],
    ['pt-br', 'pt-BR'],
    ['es-419', 'es-419'],
    ['zh-hant-tw', 'zh-Hant-TW'],
    ['yue', 'yue'],
  ])('writes %j as %j', (given, stored) => {
    expect(normalizeLanguage(given)).toBe(stored);
  });

  it.each([
    ['Spanish', /use the code "es"/],
    ['xx', /unknown language "xx"/],
    ['', /such as "es" or "pt-BR"/],
    ['es_MX', /such as "es" or "pt-BR"/],
    [7, /string/],
  ])('names the field for %j', (language, message) => {
    const make = (): Persona => draft({ language: language as string });
    expect(make).toThrow(message);
    expect(make).toThrow(expect.objectContaining({ field: 'language' }));
  });

  it('refuses a language that a provider does not offer', () => {
    expect(() => draft({ language: 'sw', providers: ['anam', 'tavus'] })).toThrow(/Tavus/);
    expect(draft({ language: 'sw', providers: ['anam'] }).language).toBe('sw');
    expect(() => draft({ language: 'ka', providers: ['tavus', 'anam'] })).toThrow(
      /providers\.anam\.language/,
    );
    // The provider's own setting is the way out when Anam accepts more than its list says.
    const anam = { avatarId: 'a', voiceId: 'v', language: 'ka' };
    expect(draft({ language: 'ka', providers: ['tavus', 'anam'], anam }).language).toBe('ka');
  });

  it('checks an order the persona gets from the server', async () => {
    const { server } = await build();
    await expect(server.validatePersona(draft({ language: 'sw' }), 'none')).rejects.toMatchObject({
      code: 'invalid_persona',
      field: 'language',
    });
  });
});

describe('requests to the providers', () => {
  it('stay as they were without a language', () => {
    const persona = draft({ providers: ['anam', 'tavus'], greeting: 'Hi' });
    const hosted = draft({ brain: 'provider', anam: { avatarId: 'a', voiceId: 'v', llmId: 'l' } });
    expect(anamConfig(persona)).not.toHaveProperty('languageCode');
    expect(tavusBody(persona).properties).not.toHaveProperty('languages');
    expect(anamConfig(hosted).systemPrompt).toBe('Coach.');
    expect(tavusBody(hosted).conversational_context).toBe(`[[psdk:${SID}.${'a'.repeat(12)}]]`);
  });

  it('carry the language in the form of each provider', () => {
    const persona = draft({ language: 'pt-BR', providers: ['anam', 'tavus'] });
    expect(anamConfig(persona).languageCode).toBe('pt');
    expect(tavusBody(persona).properties).toMatchObject({ languages: ['pt'] });
    // This server writes the replies: the provider gets the placeholder only.
    expect(anamConfig(persona).systemPrompt).not.toContain('Portuguese');
    expect(tavusBody(persona).conversational_context).not.toContain('Portuguese');
  });

  it('use the own language of Anam for Anam only', () => {
    const anam = { avatarId: 'a', voiceId: 'v', language: 'en' };
    const persona = draft({ language: 'es', providers: ['anam', 'tavus'], anam });
    expect(anamConfig(persona).languageCode).toBe('en');
    expect(tavusBody(persona).properties).toMatchObject({ languages: ['es'] });
  });

  const own = (language: string): BuildPersonaOptions['anam'] => ({
    avatarId: 'a',
    voiceId: 'v',
    language,
  });
  it.each<[BuildPersonaOptions, number]>([
    [{}, 5],
    [{ language: 'en-GB' }, 5],
    [{ language: 'es' }, 2],
    [{ anam: own('es') }, 5],
    [{ language: 'es', anam: own('en') }, 5],
  ])('wait as long as Anam does with %j', async (settings, seconds) => {
    const persona = draft({ name: 'coach', providers: ['anam'], ...settings });
    expect(anamConfig(persona).voiceDetectionOptions).toMatchObject({
      silenceBeforeAutoEndTurnSeconds: seconds,
    });
    // The browser returns to the same value when it leaves push to talk.
    const { grant } = await (await build({ personas: [persona] })).call();
    expect((grant.client_config as Data).ptt).toMatchObject({
      anam: {
        hands_free: { silenceBeforeAutoEndTurnSeconds: seconds },
        push_to_talk: { silenceBeforeAutoEndTurnSeconds: 0.8 },
      },
    });
  });

  it('tell an LLM hosted by the provider to speak it', () => {
    const persona = draft({
      brain: 'provider',
      language: 'es',
      anam: { avatarId: 'a', voiceId: 'v', llmId: 'l' },
      tavus: { faceId: 'f', palId: 'pal' },
    });
    expect(anamConfig(persona).systemPrompt).toBe(`Coach.\n\n${SPANISH}`);
    // Also after a failover, when Anam continues a call another provider began.
    expect(anamConfig(persona, 1).systemPrompt).toBe(`Coach.\n\n${SPANISH}`);
    const body = tavusBody(persona);
    expect(String(body.conversational_context).endsWith(`\n\n${SPANISH}`)).toBe(true);
    expect(ownedTavusMark(body)).toEqual([SID, 'a'.repeat(12)]);
  });

  it('leave a persona saved at Anam as it is', () => {
    const onWarning = vi.fn<(message: string) => void>();
    const saved = draft({ brain: 'provider', language: 'es', anam: { personaId: 'saved' } });
    const [persona = saved] = loadPersonas([saved], { onWarning });
    expect(onWarning.mock.calls[0]?.[0]).toMatch(/saved Anam persona/);
    expect(anamConfig(persona)).not.toHaveProperty('systemPrompt');
    expect(anamConfig(persona)).not.toHaveProperty('languageCode');
    const anam = { personaId: 'saved', promptOverride: 'Sell.' };
    const overridden = draft({ brain: 'provider', language: 'es', anam });
    expect(anamConfig(overridden).systemPrompt).toBe(`Sell.\n\n${SPANISH}`);
  });

  it.each([
    ['', 'Coach.'],
    ['Tutea.', 'Coach.\n\nTutea.'],
  ])('use the own instruction %j', (languageInstruction, prompt) => {
    const persona = draft({
      brain: 'provider',
      providers: ['anam'],
      anam: { avatarId: 'a', voiceId: 'v', llmId: 'l' },
      language: 'es',
      languageInstruction,
    });
    expect(anamConfig(persona)).toMatchObject({ systemPrompt: prompt, languageCode: 'es' });
  });

  it('ask Tavus about the language in a strict check', async () => {
    const http = new MockHttp()
      .on('GET', 'https://tavusapi.com/v2/replicas/f', { json: { status: 'completed' } })
      .on('GET', 'https://tavusapi.com/v2/pals/pal', {
        json: { layers: { llm: { base_url: 'https://host/persona/brain/v1' } } },
      })
      .on('POST', 'https://tavusapi.com/v2/conversations', { json: { status: 'ended' } });
    const server = new PersonaServer({
      brain: sayOk,
      publicBaseUrl: 'https://host',
      brainSecret: 'secret',
      tavusCallbackSecret: 'callback',
      tavusApiKey: 'tk',
      tavusPalId: 'pal',
      authorize: () => ({}),
      fetch: http.fetch,
    });
    await server.validatePersona(draft({ providers: ['tavus'], language: 'es' }), 'strict');
    await server.validatePersona(draft({ providers: ['tavus'] }), 'strict');
    const [first, second] = http.to('POST', /conversations/).map(({ body }) => body);
    expect(first).toMatchObject({ test_mode: true, properties: { languages: ['es'] } });
    expect(second).not.toHaveProperty('properties');
  });
});

describe('brains', () => {
  it.each([null, ''])(
    'see the language on every provider (instruction %j)',
    async (languageInstruction) => {
      const { seen, brain } = recordingBrain('Hola');
      const h = await build({ personas: greeter({ language: 'es', languageInstruction }), brain });
      const call = await h.call();
      await call.ask('one');
      await call.ask('two');
      expect((await call.failover('anam', 'manual')).status).toBe(200);
      await call.ask('three');
      const prompt = languageInstruction === '' ? 'Coach.' : `Coach.\n\n${SPANISH}`;
      expect(seen.map(({ persona }) => [persona.language, persona.prompt])).toEqual(
        Array(3).fill(['es', prompt]),
      );
      expect((await call.session()).persona.prompt).toBe('Coach.');
    },
  );

  it('of a chain all get the instruction', async () => {
    const down = new FakeLLM([[new LLMError('error')]]);
    const up = new FakeLLM([['Hola']]);
    const h = await build({
      personas: [draft({ name: 'coach', language: 'es' })],
      brains: { down, up },
      brainOptions: { exhaustedLine: '' },
    });
    expect(spoken(await (await h.call()).ask('Hi'))).toBe('Hola');
    expect([...down.requests, ...up.requests].map(({ system }) => system)).toEqual(
      Array(2).fill(`Coach.\n\n${SPANISH}`),
    );
  });
});

describe('spoken lines', () => {
  it('are translated once per server', async () => {
    const llm = new FakeLLM([['¡Ho', 'la!\n']]);
    const h = await build({ personas: greeter({ language: 'es' }), brains: { a: llm } });
    const call = await h.call();
    await h.call();
    const { body } = await call.failover('anam', 'manual');
    expect(h.anam.startedPersonas.map(({ greeting }) => greeting)).toEqual(['¡Hola!', '¡Hola!']);
    expect(h.tavus.startedPersonas.map(({ greeting }) => greeting)).toEqual([null]);
    expect((body.client_config as Data).greeting).toBe(false);
    expect(llm.requests.map(({ messages }) => messages[0]?.content).sort()).toEqual([
      'Hello!',
      FINAL_LINE,
    ]);
    expect(llm.requests.every(({ system }) => system.includes('into Spanish'))).toBe(true);
    expect((await call.session()).persona.brain.exhaustedLine).toBe('¡Hola!');
    expect(h.server.personas.get('coach')?.greeting).toBe('Hello!');
  });

  it('are never given to an own function, and leave no state behind', async () => {
    const down = new FakeLLM([[new LLMError('error')]]);
    const up = new FakeLLM([['¡Hola!']]);
    const own = vi.fn();
    const chain = new FallbackBrain({ own, down, up }, ['own', 'down', 'up']);
    const h = await build({ personas: greeter({ language: 'es' }), brain: chain });
    await h.call();
    expect(h.anam.startedPersonas[0]?.greeting).toBe('¡Hola!');
    expect(own).not.toHaveBeenCalled();
    expect(down.requests.length).toBeGreaterThan(0);
    expect((chain as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  it.each<[string, ScriptStep[]]>([
    ['fails', [new LLMError('error')]],
    ['is refused', [{ finish: 'refusal' }]],
    ['is empty', [' ']],
    ['never comes', [never]],
  ])('are spoken as written when the translation %s', async (_, script) => {
    const h = await build({
      personas: greeter({ language: 'es' }),
      brains: { a: new FakeLLM([script]) },
    });
    h.server.setTimings({ translationMs: 30 });
    const call = await h.call();
    expect(h.anam.startedPersonas[0]?.greeting).toBe('Hello!');
    expect((await call.session()).persona.brain.exhaustedLine).toBeNull();
    expect(h.logs.has('language.translation_failed')).toBe(true);
    expect(h.logs.text).not.toContain('Hello!');
  });

  it.each([{}, { language: 'es', languageInstruction: '' }])(
    'are left alone with %j',
    async (settings) => {
      const llm = new FakeLLM([['no']]);
      const h = await build({ personas: greeter(settings), brains: { a: llm } });
      await h.call();
      expect(h.anam.startedPersonas[0]?.greeting).toBe('Hello!');
      expect(llm.requests).toEqual([]);
    },
  );

  it.each<BuildPersonaOptions>([{ language: 'en' }, { language: 'es', brain: 'provider' }])(
    'are only the greeting with %j',
    async (settings) => {
      const llm = new FakeLLM([['Hi there!']]);
      const personas = greeter({
        providers: ['anam'],
        anam: { avatarId: 'a', voiceId: 'v', ...(settings.brain ? { llmId: 'l' } : {}) },
        ...settings,
      });
      const h = await build({ personas, brains: { a: llm } });
      await h.call();
      expect(h.anam.startedPersonas[0]?.greeting).toBe('Hi there!');
      expect(llm.requests.map(({ messages }) => messages[0]?.content)).toEqual(['Hello!']);
    },
  );

  it('are spoken as written without a built-in model', async () => {
    const h = await build({ personas: greeter({ language: 'es' }) });
    await h.call();
    expect(h.anam.startedPersonas[0]?.greeting).toBe('Hello!');
    expect(h.logs.has('language.not_translated')).toBe(true);
  });

  it('do not keep the place of a start that was given up', async () => {
    const llm = new FakeLLM([[never]]);
    const h = await build({ personas: greeter({ language: 'es' }), brains: { a: llm } });
    const stop = new AbortController();
    const [persona] = greeter({ language: 'es' });
    const starting = h.server.createSession(persona ?? draft(), { signal: stop.signal });
    await until(() => llm.requests.length);
    stop.abort();
    await expect(starting).rejects.toMatchObject({ name: 'CancelledError' });
    expect(await h.server.listSessions()).toEqual([]);
    expect(h.anam.startedPersonas).toEqual([]);
  });
});
