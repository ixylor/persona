/** Counterpart of `test_readme_api.py`: the README names the real API, and its examples run. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Express } from 'express';
import ts from 'typescript';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildPersona, PersonaServer } from '../src/index';
import { FakeProviderAdapter } from '../src/testing';
import { PublicApi } from './api-docs';

const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const EXAMPLES = fileURLToPath(new URL('./.examples', import.meta.url));

function section(title: string): string {
  const [, content] = README.split(`### ${title}\n`);
  if (content === undefined) throw new Error(`No section ${title}`);
  return content.split(/\n#{2,3} /)[0] ?? '';
}

/** The cells of each table row that begins with a name in code. */
function rows(title: string): Map<string, string[]> {
  return new Map(
    section(title)
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .map((line) => {
        const cells = line
          .split(/(?<!\\)\|/)
          .slice(1, -1)
          .map((cell) => cell.trim().replaceAll('\\|', '|'));
        return [cells[0]?.split('`')[1] ?? '', cells.slice(1)];
      }),
  );
}
const code = (value: string): string => `\`${value}\``;

describe('the tables', () => {
  const api = new PublicApi();
  /** Written shorter than the compiler prints them. */
  const shorter = new Map([
    ['Partial<IdleConfig>', 'IdleSettings'],
    [
      "(Pick<VoiceSource, 'voiceId' | 'vendor'> & { model?: string | null | undefined; })",
      'VoiceSource',
    ],
    ['Warn', '(message: string) => void'],
  ]);
  const shown = (type: string): string =>
    [...shorter].reduce((text, [long, short]) => text.replace(long, short), type);

  it.each([
    ['`new PersonaServer(options)`', 'PersonaServerOptions'],
    ['`brainOptions` keys', 'FallbackOptions'],
    ['`BrainContext`', 'BrainContext'],
    ['`loadPersonas(source, options)`', 'LoadOptions'],
    ['`buildPersona(options)`', 'BuildPersonaOptions'],
    ['`AnamSettings`', 'AnamSettings'],
    ['`IdleSettings`', 'IdleSettings'],
    ['`VoiceSource`', 'VoiceSource'],
    ['`VoiceDetection`', 'VoiceDetection'],
    ['`AnamDirectorNotes`', 'AnamDirectorNotes'],
    ['`AnamDataRetention`', 'AnamDataRetention'],
    ['`TavusSettings`', 'TavusSettings'],
    ['`TavusVoice`', 'TavusVoice'],
    ['`await server.createSession(persona, options)`', 'CreateSessionOptions'],
    ['`RunningSession`', 'RunningSession'],
    ['Session events', 'SessionEvent'],
    ['`TranscriptTurn`', 'TranscriptTurn'],
    ['`ValidationReport`', 'ValidationReport'],
    ['`SessionGrant`', 'SessionGrant'],
    ['Grant client configuration', 'ClientConfig'],
  ])('%s lists every member of %s with its type', (title, type) => {
    const listed = [...rows(title)].map(([name, [text]]) => [name, text]);
    const members = [...api.members(type)].map(([name, text]) => [name, code(shown(text))]);
    expect(Object.fromEntries(listed)).toEqual(Object.fromEntries(members));
  });

  it('list the errors, the store and the models', () => {
    const errors = [...api.members('SessionStartError').keys(), 'message'];
    expect([...rows('`SessionStartError`').keys(), 'name'].sort()).toEqual(errors.sort());
    const store = section('`SessionStore`');
    for (const name of api.members('SessionStore').keys()) expect(store).toContain(`${name}(`);
    for (const model of ['AzureOpenAIBrain', 'AnthropicBrain', 'GoogleBrain'])
      for (const option of api.members(`${model}Options`).keys())
        expect(rows('Built-in models').get(model)?.[0]).toContain(code(option));
  });

  it('list every operation of the server', () => {
    const operations = [...rows('`PersonaServer` operations').keys()].sort();
    expect(operations).toEqual([...api.members('PersonaServer').keys(), 'fromEnv'].sort());
  });

  it('have the real defaults of a persona', () => {
    const defaultOf = (title: string, name: string): string | undefined =>
      rows(title).get(name)?.[1];
    const show = (value: unknown): string =>
      code(typeof value === 'string' ? `'${value}'` : JSON.stringify(value));
    const persona = buildPersona({
      idle: true,
      anam: {
        avatarId: 'a',
        voiceId: 'v',
        voiceDetection: {},
        directorNotes: {},
        voiceSource: { vendor: 'cartesia', voiceId: 'x' },
      },
      tavus: { faceId: 'f', tts: { engine: 'cartesia', externalVoiceId: 'x' } },
    });
    const { anam, tavus } = persona.providers;
    const checked: [string, object | null | undefined][] = [
      ['`IdleSettings`', persona.idle],
      ['`VoiceSource`', anam?.voiceSource],
      ['`VoiceDetection`', anam?.voiceDetection],
      ['`AnamDirectorNotes`', anam?.directorNotes],
      ['`AnamDataRetention`', anam?.dataRetention],
      ['`TavusSettings`', { ...tavus, tts: null }],
      ['`TavusVoice`', tavus?.tts],
    ];
    for (const [title, settings] of checked)
      for (const [name, value] of Object.entries(settings ?? {}))
        if (defaultOf(title, name) !== 'Required')
          expect([title, name, defaultOf(title, name)]).toEqual([title, name, show(value)]);
    const title = '`buildPersona(options)`';
    expect(defaultOf(title, 'maxSessionSeconds')).toBe(show(persona.maxSessionSeconds));
    expect(defaultOf(title, 'inputMode')).toBe(show(persona.input.mode));
  });
});

describe('the examples', () => {
  const examples = [...README.matchAll(/```ts\n([\s\S]*?)```/g)].map(([, text]) => text ?? '');

  /** Files with the examples, next to what they import. */
  function write(): string[] {
    mkdirSync(EXAMPLES, { recursive: true });
    onTestFinished(() => {
      rmSync(EXAMPLES, { recursive: true, force: true });
    });
    const persona = `import { PersonaServer } from '@ixylor/persona-server';\nexport const server = new PersonaServer();\n`;
    writeFileSync(`${EXAMPLES}/persona.ts`, persona);
    return examples.map((text, index) => {
      const path = `${EXAMPLES}/example-${index}.ts`;
      writeFileSync(path, text.replace(/'(\.\.\/)+persona'/, "'./persona'"));
      return path;
    });
  }

  it('compile', () => {
    expect(examples.length).toBeGreaterThan(5);
    const files = write();
    const { config } = ts.readConfigFile('tsconfig.json', (path) => ts.sys.readFile(path)) as {
      config: unknown;
    };
    const { options } = ts.parseJsonConfigFileContent(config, ts.sys, process.cwd());
    const program = ts.createProgram(files, {
      ...options,
      noEmit: true,
      // As strict as a new TypeScript project, not more.
      exactOptionalPropertyTypes: false,
      paths: {
        '@ixylor/persona-server': [`${process.cwd()}/src/index.ts`],
        '@ixylor/persona-server/*': [`${process.cwd()}/src/*.ts`],
      },
    });
    const problems = files.flatMap((file) =>
      ts
        .getPreEmitDiagnostics(program, program.getSourceFile(file.replaceAll('\\', '/')))
        .map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, ' ')),
    );
    expect(problems).toEqual([]);
  }, 60_000);

  it('include a start endpoint that works and never repeats bad input', async () => {
    const example = examples.find((text) => text.includes('/api/avatar/start')) ?? '';
    mkdirSync(EXAMPLES, { recursive: true });
    const path = `${EXAMPLES}/start.ts`;
    // Only the port differs: the test asks the application itself.
    writeFileSync(path, `${example.split('const http = ')[0] ?? ''}\nexport { app, server };\n`);
    for (const [name, value] of Object.entries({
      APP_SESSION_TOKEN: 'app-token',
      PERSONA_PUBLIC_BASE_URL: 'https://host',
      PERSONA_BRAIN_SECRET: 'brain-secret',
      ANAM_API_KEY: '',
      TAVUS_API_KEY: '',
    }))
      vi.stubEnv(name, value);
    const fromEnv = PersonaServer.fromEnv.bind(PersonaServer);
    vi.spyOn(PersonaServer, 'fromEnv').mockImplementation((options) =>
      fromEnv({ ...options, adapters: { anam: new FakeProviderAdapter('anam') } }),
    );
    const { app, server } = (await import(/* @vite-ignore */ path)) as {
      app: Express;
      server: PersonaServer;
    };
    const http = createServer(app);
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    onTestFinished(async () => {
      rmSync(EXAMPLES, { recursive: true, force: true });
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      http.closeAllConnections();
      http.close();
      await server.stop();
    });
    const ask = async (body: unknown, token = 'app-token'): Promise<[number, string]> => {
      const { port } = http.address() as AddressInfo;
      const answer = await fetch(`http://127.0.0.1:${port}/api/avatar/start`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return [answer.status, await answer.text()];
    };
    const wrong = { input_mode: 'private'.repeat(1500) };
    expect((await ask(wrong, 'other'))[0]).toBe(401);
    const [status, text] = await ask(wrong);
    expect([status, text.includes('private')]).toEqual([422, false]);
    const [started, grant] = await ask({ input_mode: 'push_to_talk' });
    expect([started, JSON.parse(grant)]).toMatchObject([200, { provider: 'anam', attempt: 1 }]);
    expect((await ask({}))[0]).toBe(429); // one call per user
  });
});
