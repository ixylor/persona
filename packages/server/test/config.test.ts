/** Counterpart of `test_config_providers.py`, `test_director_notes.py` and `test_contracts_properties.py`. */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { buildPersona, loadPersonas, parsePersona, PersonaConfigError } from '../src/index';
import { envSettings } from '../src/config';
import { exportContracts, SCHEMAS } from '../src/contracts';
import { HttpStatusError, ProviderResponse } from '../src/http';
import { findMarker, makeMarker, stripMarker, stripPerception } from '../src/marker';
import { newSession } from '../src/models';
import { AnamAdapter } from '../src/providers/anam';
import { TavusAdapter } from '../src/providers/tavus';
import { build, coach, FIXTURES, type Data } from './kit';

const folder = (): string => mkdtempSync(join(tmpdir(), 'persona-'));

/** The smallest valid persona file. */
const minimal = (changes: Data = {}): Data => ({
  name: 'small',
  failover: { order: ['anam'] },
  providers: { anam: { avatar_id: 'a', voice_id: 'v' } },
  ...changes,
});

function anamConfig(persona = coach()): Data {
  const session = newSession({ id: `ps_${'a'.repeat(26)}`, persona, provider: 'anam' });
  const adapter = new AnamAdapter({ apiKey: 'key', llmId: 'llm' });
  return adapter.tokenBody(session, persona).personaConfig as Data;
}

describe('persona files', () => {
  it('load the fixtures of the Python server unchanged', () => {
    const [persona] = loadPersonas(FIXTURES);
    expect(persona).toMatchObject({
      name: 'coach',
      greeting: 'Hello.',
      failover: { order: ['anam', 'tavus'], startTimeoutMs: 15_000, mediaStallMs: 8000 },
      maxSessionSeconds: 900,
      providers: {
        anam: { avatarId: 'a1', voiceDetection: { endOfSpeechSensitivity: 0.5 } },
        tavus: { palId: 'p1', perception: 'off', tts: { externalVoiceId: 'v2' } },
      },
    });
  });

  it('may be JSON, YAML, single personas and lists', () => {
    const path = folder();
    writeFileSync(
      join(path, 'b.json'),
      JSON.stringify([minimal({ name: 'b1' }), minimal({ name: 'b2' })]),
    );
    writeFileSync(join(path, 'a.yml'), JSON.stringify(minimal({ name: 'a' })));
    writeFileSync(join(path, 'notes.txt'), 'ignored');
    expect(loadPersonas(path).map(({ name }) => name)).toEqual(['a', 'b1', 'b2']);
    expect(loadPersonas(join(path, 'a.yml'))).toHaveLength(1);
  });

  it('read YAML as version 1.1, where words like off and no are booleans', () => {
    const file = join(folder(), 'p.yaml');
    writeFileSync(
      file,
      'name: p\nname: last\nlanguage: no\nidle: on\nfailover: {order: [tavus]}\ninput: {camera: off}\n' +
        'providers:\n  tavus: {face_id: f, pal_id: p, perception: off}\nmetadata: {letter: y, big: Y, oct: 010}\n',
    );
    expect(loadPersonas(file)[0]).toMatchObject({
      name: 'last',
      language: 'no',
      idle: { afterSeconds: 180, endAfterSeconds: 120 },
      input: { camera: 'off' },
      providers: { tavus: { perception: 'off' } },
      metadata: { letter: 'y', big: 'Y', oct: 8 },
    });
  });

  it.each([
    ['broken.json', '{', /broken\.json: /],
    ['broken.yaml', 'a: [', /broken\.yaml: /],
    ['empty.yaml', '', /empty\.yaml: Input should be a valid dictionary/],
    ['list.json', JSON.stringify([minimal(), minimal({ name: 'Bad' })]), /list\.json\[1\]: name: /],
    ['twice.json', JSON.stringify([minimal(), minimal()]), /name: duplicate persona small/],
    ['persona.toml', '', /unsupported persona file suffix '\.toml'/],
  ])('name the file of a problem in %s', (name, content, message) => {
    const file = join(folder(), name);
    writeFileSync(file, content);
    expect(() => loadPersonas(file)).toThrow(message);
  });

  it('accept numbers and switches written as text', () => {
    const persona = parsePersona(
      minimal({
        max_session_seconds: '600',
        ending_soon_seconds: 30.0,
        idle: { after_seconds: '20.5', end_after_seconds: null },
        input: { perception_to_brain: 'yes', camera_to_provider: 0 },
      }),
    );
    expect(persona).toMatchObject({
      maxSessionSeconds: 600,
      endingSoonSeconds: 30,
      idle: { afterSeconds: 20.5, endAfterSeconds: null },
      input: { perceptionToBrain: true, cameraToProvider: false },
    });
  });

  it('accept names in camelCase as well', () => {
    const persona = coach();
    expect(parsePersona(persona)).toEqual(persona);
  });
});

describe('invalid personas', () => {
  it.each<[Data, string, RegExp]>([
    [{ failover: { order: [] } }, 'failover.order', /1\.\.3 unique/],
    [{ failover: { order: ['anam', 'anam'] } }, 'failover.order', /unique/],
    [{ failover: { order: ['anam', 'other'] } }, 'failover.order.1', /'anam' or 'tavus'/],
    [{ failover: { return_to_primary: true } }, 'failover.return_to_primary', /False/],
    [{ failover: { start_timeout_ms: 999 } }, 'failover.start_timeout_ms', /equal to 1000/],
    [{ failover: undefined }, 'failover', /Field required/],
    [{ name: 'Bad Name' }, 'name', /pattern/],
    [{ name: 1 }, 'name', /valid string/],
    [{ input: { camera_to_provider: true, camera: 'off' } }, 'input.camera', /conflicts/],
    [{ input: { camera_to_provider: 'maybe' } }, 'input.camera_to_provider', /interpret/],
    [{ max_session_seconds: 29 }, 'max_session_seconds', /30/],
    [{ max_session_seconds: 60.5 }, 'max_session_seconds', /fractional/],
    [{ max_session_seconds: 'long' }, 'max_session_seconds', /unable to parse/],
    [{ max_session_seconds: [] }, 'max_session_seconds', /valid integer/],
    [{ max_session_seconds: Infinity }, 'max_session_seconds', /infinity/],
    [{ idle: { after: 1 } }, 'idle.after', /Extra inputs/],
    [{ idle: { after_seconds: 'x' } }, 'idle.after_seconds', /number/],
    [{ idle: { after_seconds: {} } }, 'idle.after_seconds', /number/],
    [{ metadata: [] }, 'metadata', /dictionary/],
    [{ providers: {} }, 'providers.anam', /required by failover/],
    [{ providers: { anam: {} } }, 'providers.anam', /avatar_id is required/],
    [{ providers: { anam: { avatar_id: 'a' } } }, 'providers.anam', /voice_id is required/],
    [{ providers: { anam: { avatar_id: '' } } }, 'providers.anam.avatar_id', /at least 1/],
    [
      { providers: { anam: { persona_id: 'p', llm_id: 'l' } } },
      'providers.anam',
      /cannot be combined with llm_id/,
    ],
    [{ failover: {}, providers: {} }, 'providers', /at least one provider/],
  ])('%j is reported at %s', (change, field, message) => {
    try {
      parsePersona(minimal(change));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PersonaConfigError);
      expect(error).toMatchObject({ field, code: 'invalid_persona', httpStatus: 422 });
      expect((error as Error).message).toMatch(message);
    }
  });

  it('need perception for a camera, and Tavus alone when it is required', () => {
    const tavus = {
      providers: { tavus: { palId: null, tts: null } },
      failover: { order: ['tavus'] },
    };
    expect(() => coach({ ...tavus, input: { cameraToProvider: true } })).toThrow(
      /input\.camera_to_provider requires/,
    );
    expect(() => coach({ ...tavus, input: { camera: 'optional' } })).toThrow(
      /input\.camera requires/,
    );
    expect(() => coach({ input: { camera: 'required' } })).toThrow(/camera: required/);
  });

  it('cannot have a Fish voice at Tavus', () => {
    expect(() => coach({ providers: { tavus: { tts: { engine: 'fish' } } } })).toThrow(
      /'cartesia' or 'elevenlabs'/,
    );
  });

  it('cannot use a provider without a key', () => {
    expect(() => loadPersonas(FIXTURES, { available: new Set(['anam']) })).toThrow(
      /failover\.order: missing server key for tavus/,
    );
  });
});

describe('voices of both providers', () => {
  const warningsFor = (voiceSource: Data): string[] => {
    const onWarning = vi.fn<(message: string) => void>();
    loadPersonas([coach({ providers: { anam: { voiceSource } } })], { onWarning });
    return onWarning.mock.calls.map(([message]) => message);
  };

  it('are compared when the source of the Anam voice is known', () => {
    expect(warningsFor({ provider: 'elevenlabs', voice_id: 'a' })).toEqual([
      'voice will change on failover',
    ]);
    expect(warningsFor({ vendor: 'cartesia', voiceId: 'v2', model: 'sonic-2' })).toEqual([
      'voice model will change on failover',
    ]);
    expect(warningsFor({ vendor: 'cartesia', voiceId: 'v2' })).toEqual([]);
    expect(warningsFor({ vendor: 'fish', voiceId: 'f' })[0]).toMatch(/impossible/);
  });

  it('are reported as a process warning by default', () => {
    const emit = vi.spyOn(process, 'emitWarning').mockReturnValue();
    loadPersonas([
      coach({ providers: { anam: { voiceSource: { vendor: 'fish', voiceId: 'f' } } } }),
    ]);
    expect(emit).toHaveBeenCalledOnce();
    emit.mockRestore();
  });
});

it('reads the environment', () => {
  const settings = envSettings({ PERSONA_BRAIN_SECRET: 'brain', ANAM_API_KEY: 'anam' });
  expect(settings).toMatchObject({ brainSecret: 'brain', anamApiKey: 'anam', tavusApiKey: null });
});

describe('failures of a provider', () => {
  const failure = (status: number, text = ''): HttpStatusError => {
    const url = 'https://provider/x';
    const response = new ProviderResponse('POST', url, status, new Headers(), text);
    return new HttpStatusError('failure', 'POST', url, response);
  };
  const anam = new AnamAdapter({ apiKey: 'k' });
  const tavus = new TavusAdapter({ apiKey: 'k' });

  it.each([
    [402, 'failover'],
    [429, 'failover'],
    [503, 'failover'],
    [400, 'config'],
    [401, 'config'],
    [403, 'config'],
    [422, 'config'],
    [302, 'fatal'],
  ])('with status %i are "%s"', (status, kind) => {
    expect(anam.classifyError(failure(status))).toBe(kind);
    expect(tavus.classifyError(failure(status))).toBe(kind);
  });

  it('are temporary when Tavus has too many conversations', () => {
    expect(
      tavus.classifyError(failure(400, '{"message":"Maximum concurrent conversations"}')),
    ).toBe('failover');
    expect(tavus.classifyError(new Error('other'))).toBe('fatal');
    expect(anam.classifyError(new Error('other'))).toBe('fatal');
  });
});

describe('director notes', () => {
  const draft = (anam: Data): ReturnType<typeof buildPersona> =>
    buildPersona({
      prompt: 'Coach.',
      providers: ['anam'],
      anam: { avatarId: 'a', voiceId: 'v', ...anam },
    });

  it('are sent in the spelling of Anam', () => {
    const warm = draft({
      avatarModel: 'cara-4.1-express',
      directorNotes: { presetStyle: 'warm', expressivity: 0 },
    });
    expect(anamConfig(warm)).toMatchObject({
      avatarModel: 'cara-4.1-express',
      directorNotes: { presetStyle: 'warm', expressivity: 0 },
    });
    const notes = {
      customStylePrompt: 'Calm and serious.',
      customIdlingStylePrompt: 'Listens closely.',
    };
    expect(anamConfig(draft({ directorNotes: notes })).directorNotes).toEqual(notes);
  });

  it('are left out when there are none', () => {
    expect(anamConfig(draft({}))).not.toHaveProperty('directorNotes');
    expect(anamConfig(draft({ directorNotes: {} }))).not.toHaveProperty('directorNotes');
  });

  it.each<[Data, RegExp]>([
    [{ presetStyle: 'warm', customStylePrompt: 'Calm.' }, /preset_style/],
    [{ presetStyle: 'warm', customIdlingStylePrompt: 'Calm.' }, /preset_style/],
    [{ presetStyle: 'bored' }, /neutral/],
    [{ expressivity: 1.1 }, /less than or equal to 1/],
    [{ customStylePrompt: 'x'.repeat(2001) }, /2000/],
    [{ mood: 'warm' }, /Extra inputs/],
  ])('that Anam would refuse are refused early: %j', (directorNotes, message) => {
    expect(() => draft({ directorNotes })).toThrow(message);
  });

  it('that Anam would ignore are reported', () => {
    const directorNotes = { presetStyle: 'warm' };
    expect(() =>
      draft({ avatarId: null, voiceId: null, personaId: 'saved', directorNotes }),
    ).toThrow(/persona_id/);
    expect(() => draft({ avatarModel: 'cara-3', directorNotes })).toThrow(/cara-3/);
    expect(() => draft({ avatarModel: 'cara-4', directorNotes })).not.toThrow();
  });
});

describe('contracts', () => {
  it('are written byte for byte as they are in the repository', () => {
    const target = join(folder(), 'new', 'schemas');
    exportContracts(target);
    const source = join(__dirname, '../../../contracts');
    expect(readdirSync(target).sort()).toEqual(
      readdirSync(source)
        .filter((name) => name !== 'ptt-canonical.json')
        .sort(),
    );
    for (const name of readdirSync(target))
      expect(readFileSync(join(target, name))).toEqual(readFileSync(join(source, name)));
    expect(Object.keys(SCHEMAS)).toHaveLength(9);
  });
});

describe('text from providers', () => {
  const hex = (length: number): fc.Arbitrary<string> =>
    fc
      .array(fc.constantFrom(...'0123456789abcdef'), { minLength: length, maxLength: length })
      .map((c) => c.join(''));
  const plain = fc
    .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz 0123456789'), { maxLength: 100 })
    .map((letters) => letters.join(''));

  it('keeps nothing of a marker', async () => {
    await fc.assert(
      fc.property(hex(26), fc.option(hex(12)), (id, key) => {
        const text = `before ${makeMarker(`ps_${id}`, key)} after`;
        expect(findMarker(text)).toEqual([`ps_${id}`, key]);
        expect(stripMarker(text)).toBe('before  after');
      }),
    );
  });

  it('loses only perception blocks', async () => {
    await fc.assert(
      fc.property(plain, (text) => {
        expect(stripPerception(text)).toBe(text.trim());
        const tagged = `${text}<user_emotions>hidden</user_emotions>${text}`;
        expect(stripPerception(tagged)).toBe((text + text).trim());
      }),
    );
  });

  it('is stored once, however often the provider repeats it', async () => {
    const h = await build({ maxConcurrentSessions: 100 });
    const words = fc.array(fc.constantFrom(...'abcdefghij'), { minLength: 1, maxLength: 20 });
    await fc.assert(
      fc.property(words, async (letters) => {
        const call = await h.call();
        for (let i = 0; i < 2; i += 1) expect((await call.ask(letters.join(''))).status).toBe(200);
        expect((await call.history()).filter(({ role }) => role === 'user')).toHaveLength(1);
      }),
      { numRuns: 20 },
    );
  });

  it.each(['not-a-session', `ps_${'A'.repeat(26)}`])('has no marker for the id %j', (id) => {
    expect(() => makeMarker(id)).toThrow(/session id/);
  });

  it('has no marker for a wrong attempt key', () => {
    expect(() => makeMarker(`ps_${'a'.repeat(26)}`, 'short')).toThrow(/attempt key/);
  });
});
