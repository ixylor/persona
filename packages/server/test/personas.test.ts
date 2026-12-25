/** Counterpart of `test_personas.py` and `test_store_clock.py`. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryStore,
  loadPersonas,
  PersonaServer,
  type PersonaServerOptions,
  type ProviderName,
} from '../src/index';
import { newSession, transcriptTurn } from '../src/models';
import { FakeProviderAdapter } from '../src/testing';
import { build, coach, DetachedStore, Logs, sayOk, TestClock, type Data } from './kit';

const fakes = (): Record<ProviderName, FakeProviderAdapter> => ({
  anam: new FakeProviderAdapter('anam'),
  tavus: new FakeProviderAdapter('tavus'),
});
const DEPLOYMENT = { brain: sayOk, publicBaseUrl: 'https://host', brainSecret: 'secret' };
const server = (options: PersonaServerOptions): PersonaServer =>
  new PersonaServer({ ...DEPLOYMENT, logger: new Logs(), ...options });
const inherited = (changes: Data = {}): ReturnType<typeof coach> =>
  coach({ failover: { order: null }, ...changes });

afterEach(() => {
  vi.useRealTimers();
});

describe('the order of a persona without one', () => {
  it('is Anam, then Tavus, limited to its own settings', () => {
    const persona = inherited();
    expect(loadPersonas([persona])[0]?.failover.order).toEqual(['anam', 'tavus']);
    expect(persona.failover.order).toBeNull();
    const [only] = loadPersonas([inherited({ providers: { tavus: null } })], {
      providerOrder: ['tavus', 'anam'],
    });
    expect(only?.failover.order).toEqual(['anam']);
  });

  it('leaves out a provider without a key', () => {
    const { personas } = server({ personas: [inherited()], anamApiKey: 'k', anamLlmId: 'l' });
    expect(personas.get('coach')?.failover.order).toEqual(['anam']);
  });

  it('is an error when no provider is left', () => {
    expect(() =>
      loadPersonas([inherited(), inherited({ name: 'other', providers: { anam: null } })], {
        available: new Set(['anam']),
      }),
    ).toThrow(/personas\[1\]: failover\.order: none .*\(anam\)/);
  });

  it('never replaces an explicit one', () => {
    expect(loadPersonas([coach()], { providerOrder: ['tavus'] })[0]?.failover.order).toEqual([
      'anam',
      'tavus',
    ]);
  });

  it('comes from the server also for personas set later', async () => {
    const h = await build({ providerOrder: ['tavus', 'anam'] });
    expect(h.server.setPersona(inherited({ name: 'later' })).failover.order).toEqual([
      'tavus',
      'anam',
    ]);
  });

  it('is what camera rules and voice checks look at', () => {
    const tavus = { palId: null, tts: null };
    const camera = inherited({ providers: { tavus }, input: { cameraToProvider: true } });
    const anam = new Set(['anam']);
    expect(loadPersonas([camera], { available: anam })[0]?.failover.order).toEqual(['anam']);
    expect(() => loadPersonas([camera])).toThrow(/input\.camera_to_provider requires/);
    const required = inherited({ input: { camera: 'required' } });
    expect(loadPersonas([required], { available: new Set(['tavus']) })).toHaveLength(1);
    expect(() => loadPersonas([required])).toThrow(/camera: required needs every provider/);
    const onWarning = vi.fn();
    const voiceSource = { vendor: 'cartesia', voiceId: 'different' };
    loadPersonas([inherited({ providers: { anam: { voiceSource } } })], {
      available: anam,
      onWarning,
    });
    expect(onWarning).not.toHaveBeenCalled();
  });
});

describe('the provider order of a server', () => {
  it.each<[unknown, RegExp]>([
    [[], /expected 1\.\.3 unique providers/],
    [['anam', 'tavus', 'anam', 'tavus'], /expected 1\.\.3 unique providers/],
    [['anam', 'anam'], /expected 1\.\.3 unique providers/],
    [['foo'], /unknown provider 'foo'/],
    [['tavus'], /tavus is not configured \(set TAVUS_API_KEY\)/],
    ['anam', /sequence/],
    [new Set(['anam']), /sequence/],
    [{ anam: true }, /sequence/],
    [1, /sequence/],
    [['anam', []], /strings/],
    [[1], /strings/],
  ])('refuses %j', (order, message) => {
    const providerOrder = order as string[];
    expect(() => server({ anamApiKey: 'key', providerOrder })).toThrow(message);
  });

  const env = { PERSONA_PUBLIC_BASE_URL: 'https://host', PERSONA_BRAIN_SECRET: 'secret' };
  it.each([
    [' tavus , anam ', undefined, ['tavus', 'anam']],
    ['tavus,', null, ['anam', 'tavus']],
  ])('is read from the environment: %j with %j', (value, providerOrder, expected) => {
    const { personas } = PersonaServer.fromEnv(
      { brain: sayOk, personas: [inherited()], adapters: fakes(), providerOrder },
      { ...env, PERSONA_PROVIDER_ORDER: value },
    );
    expect(personas.get('coach')?.failover.order).toEqual(expected);
  });

  it.each(['', 'tavus, ,anam', 'tavus,'])('refuses the empty name in %j', (value) => {
    expect(() =>
      PersonaServer.fromEnv({ brain: sayOk }, { ...env, PERSONA_PROVIDER_ORDER: value }),
    ).toThrow(/provider_order: empty entry/);
  });
});

describe('the registry', () => {
  it('sets, replaces and removes personas, detached from the caller', async () => {
    const h = await build();
    const metadata = { nested: { value: 1 } };
    const added = h.server.setPersona(coach({ name: 'demo', metadata }));
    metadata.nested.value = 2;
    added.prompt = 'changed by the caller';
    expect(h.server.personas.get('demo')).toMatchObject({
      prompt: 'You are a calm coach.',
      metadata: { nested: { value: 1 } },
    });
    expect(h.server.setPersona(coach({ name: 'demo', prompt: 'New' })).prompt).toBe('New');
    expect(h.server.personas.get('demo')?.prompt).toBe('New');
    expect(h.server.removePersona('demo')).toBe(true);
    expect(h.server.removePersona('demo')).toBe(false);
  });

  it('may be empty', () => {
    expect(server({}).personas.size).toBe(0);
  });

  it('warns once about voices that differ', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockReturnValue();
    const h = await build();
    const voiceSource = { vendor: 'elevenlabs', voiceId: 'different' };
    const persona = coach({ providers: { anam: { voiceSource } } });
    h.server.setPersona(persona);
    h.server.setPersona(persona);
    expect(emit.mock.calls.map(([message]) => message)).toEqual(['voice will change on failover']);
    emit.mockRestore();
  });

  it.each<[PersonaServerOptions, Data, RegExp]>([
    [{}, {}, /missing server key for anam/],
    [{ anamApiKey: 'key' }, { failover: { order: ['anam'] } }, /anam_llm_id missing/],
    [
      { tavusApiKey: 'key' },
      { failover: { order: ['tavus'] }, providers: { tavus: { palId: null } } },
      /providers\.tavus\.pal_id missing/,
    ],
  ])('refuses a persona the server cannot start (%#)', (keys, changes, message) => {
    const target = server({ tavusCallbackSecret: 'callback', ...keys });
    expect(() => target.setPersona(coach(changes))).toThrow(message);
    expect(target.personas.size).toBe(0);
  });

  it('never changes a running call', async () => {
    const h = await build();
    const first = await h.call();
    expect(first.grant.remaining).toEqual(['tavus']);
    h.server.setPersona(
      inherited({
        prompt: 'New prompt',
        input: { cameraToProvider: true },
        providers: { tavus: null },
      }),
    );
    const second = await h.call();
    expect(h.server.removePersona('coach')).toBe(true);
    expect((await h.post('/sessions', { persona: 'coach' })).status).toBe(404);
    expect((await first.session()).persona.prompt).toBe('You are a calm coach.');
    expect((await second.session()).persona.prompt).toBe('New prompt');
    const moved = await first.failover('anam');
    expect(moved.body).toMatchObject({
      provider: 'tavus',
      client_config: { camera_to_provider: false, camera: 'off' },
    });
  });
});

describe('the persona loader', () => {
  it('is asked once per name, and its persona gets the order of the server', async () => {
    const personaLoader = vi.fn(async () => inherited());
    const h = await build({ personas: [], personaLoader, providerOrder: ['tavus', 'anam'] });
    const [first] = [await h.call(), await h.call()];
    expect(personaLoader.mock.calls).toEqual([['coach']]);
    expect(first.grant).toMatchObject({ provider: 'tavus', remaining: ['anam'] });
    expect([...h.server.personas.keys()]).toEqual(['coach']);
  });

  it('gives way to a persona registered meanwhile', async () => {
    const h = await build({
      personas: [],
      personaLoader: async () => {
        h.server.setPersona(coach({ prompt: 'Registered' }));
        return coach({ prompt: 'Loaded' });
      },
    });
    expect((await (await h.call()).session()).persona.prompt).toBe('Registered');
  });

  it('may not know a name', async () => {
    const h = await build({ personaLoader: async () => null });
    const answer = await h.post('/sessions', { persona: 'missing' });
    expect([answer.status, answer.body]).toEqual([404, { detail: { error: 'persona_not_found' } }]);
    expect((await (await build()).post('/sessions', { persona: 'missing' })).status).toBe(404);
  });

  it.each(['raises', 'invalid', 'wrong-name', 'timeout'])(
    'that %s is reported safely',
    async (failure) => {
      const secret = 'private-loader-data';
      const h = await build({
        personaLoader: async () => {
          if (failure === 'raises') throw new Error(secret);
          if (failure === 'timeout') return new Promise<never>(() => undefined);
          return failure === 'invalid' ? { name: secret } : coach();
        },
      });
      if (failure === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const asked = h.post('/sessions', { persona: 'missing' });
      if (failure === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
      const answer = await asked;
      vi.useRealTimers();
      expect([answer.status, answer.body]).toEqual([503, { error: 'persona_unavailable' }]);
      expect(h.logs.has('persona.loader.failed')).toBe(true);
      expect(h.logs.text).not.toContain(secret);
      expect(h.server.personas.has('missing')).toBe(false);
      expect(await h.server.listSessions()).toEqual([]);
    },
  );

  it('may return a persona this server cannot start', async () => {
    const h = await build({
      personaLoader: async () => coach({ name: 'x', brain: { order: ['no'] } }),
    });
    const answer = await h.post('/sessions', { persona: 'x' });
    expect([answer.status, answer.body.error]).toEqual([422, 'brain_unavailable']);
  });
});

describe('the store in memory', () => {
  const clock = new TestClock();
  const session = (changes: Data = {}): ReturnType<typeof newSession> =>
    newSession({
      id: `ps_${'a'.repeat(26)}`,
      persona: coach(),
      provider: 'anam',
      createdAt: clock.now,
      ...changes,
    });

  it('forgets an ended call after its time', async () => {
    const store = new InMemoryStore({ ttlSeconds: 60, clock: clock.read });
    const ended = session({ status: 'ended' });
    await store.create(ended);
    clock.advance(60);
    expect(await store.get(ended.id)).toBe(ended);
    clock.advance(1);
    expect(await store.get(ended.id)).toBeNull();
  });

  it.each([
    ['active', false],
    ['starting', false],
    ['ended', true],
  ] as const)(
    'never forgets a call that may still cost money: %s, %s',
    async (status, needsCleanup) => {
      const store = new InMemoryStore({ ttlSeconds: 60, clock: clock.read });
      const open = session({ status, needsCleanup });
      await store.create(open);
      clock.advance(61);
      expect(await store.get(open.id)).toBe(open);
      expect(await store.listActive()).toEqual([open]);
    },
  );

  it('uses the clock of its server', async () => {
    const old = new TestClock();
    old.now = new Date('2020-01-01T00:00:00Z');
    const { store } = server({ adapters: {}, clock: old.read });
    const ended = session({ status: 'ended', createdAt: old.now });
    await store.create(ended);
    expect(await store.get(ended.id)).toBe(ended);
  });

  it('keeps 500 turns of the brain and 500 of other sources', async () => {
    const store = new InMemoryStore();
    const { id } = session();
    await store.create(session());
    for (const source of ['brain', 'client'] as const)
      for (let i = 0; i < 501; i += 1)
        await store.appendTurn(
          id,
          transcriptTurn({ role: 'user', text: `${source} ${i}`, provider: 'anam', source }),
        );
    const history = (await store.get(id))?.history ?? [];
    expect(history).toHaveLength(1000);
    expect(history.map(({ text }) => text)).not.toContain('brain 0');
    expect(history.map(({ text }) => text)).not.toContain('client 0');
    await expect(
      store.appendTurn(
        'unknown',
        transcriptTurn({ role: 'user', text: '', provider: 'anam', source: 'brain' }),
      ),
    ).rejects.toThrow(/Unknown session/);
  });

  it('never loses turns to a caller with an older copy', async () => {
    const store = new DetachedStore();
    await store.create(session());
    const { id } = session();
    const older = await store.get(id);
    await store.appendTurn(
      id,
      transcriptTurn({ role: 'user', text: 'new', provider: 'anam', source: 'brain' }),
    );
    if (older) await store.update({ ...older, rejoins: 3 });
    expect(await store.get(id)).toMatchObject({ rejoins: 3, history: [{ text: 'new' }] });
  });
});
