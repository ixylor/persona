/** Counterpart of `test_website_examples.py`: the Node.js examples of the guides compile. */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it, onTestFinished } from 'vitest';

const WEBSITE = new URL('../../../website/', import.meta.url);
const FOLDER = fileURLToPath(new URL('./.website-examples', import.meta.url));

/** What the examples import from the reader's own application. */
const APPLICATION = {
  auth: `
    export async function requireUser(_: unknown): Promise<string | null> { return 'user'; }
    export async function authenticate(_: unknown): Promise<{ id: number } | null> { return { id: 1 }; }
    export async function authenticateAndRateLimit(_: unknown): Promise<string | null> { return 'user'; }
    export const authorize = () => null;
    export const rateLimiter = { allow: async (_: string) => true };`,
  brain: `
    import type { BrainContext } from '@ixylor/persona-server';
    export async function* brain(_: BrainContext) { yield 'Hi'; }`,
  llm: `
    export const myLlm = {
      async *stream(_prompt: string, _messages: readonly unknown[], _options: { signal: AbortSignal }) { yield 'Hi'; },
    };`,
  persona: `
    import { PersonaServer } from '@ixylor/persona-server';
    export const server = new PersonaServer();`,
};

/** The Node.js examples of each page, by file name. */
function pages(): Map<string, Map<string, string>> {
  const found = new Map<string, Map<string, string>>();
  const docs = new URL('app/docs/', WEBSITE);
  for (const page of ['.', ...readdirSync(docs)]) {
    const file = new URL(`${page}/page.mdx`, docs);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    const examples = new Map<string, string>();
    for (const [, node = ''] of text.matchAll(/<InNode>([\s\S]*?)<\/InNode>/g))
      for (const [, title = '', code = ''] of node.matchAll(
        /```ts title="([^"]*)"\n([\s\S]*?)\n```/g,
      )) {
        const name = /^[\w.]+(?=\.ts)/.exec(title)?.[0] ?? `example-${String(examples.size)}`;
        examples.set(examples.has(name) ? `${name}-${String(examples.size)}` : name, code);
      }
    if (examples.size > 0) found.set(page, examples);
  }
  const snippets = readFileSync(new URL('lib/snippets.ts', WEBSITE), 'utf8');
  const home = /\n {2}node: `([\s\S]*?)`,\n/.exec(snippets)?.[1];
  if (home === undefined) throw new Error('The home page has no Node.js example');
  return found.set('home', new Map([['app', home]]));
}

it('compiles every example', () => {
  onTestFinished(() => {
    rmSync(FOLDER, { recursive: true, force: true });
  });
  const files = [...pages()].flatMap(([page, examples]) => {
    const folder = `${FOLDER}/${page === '.' ? 'overview' : page}`;
    mkdirSync(folder, { recursive: true });
    for (const [name, code] of Object.entries(APPLICATION))
      if (!examples.has(name)) writeFileSync(`${folder}/${name}.ts`, code);
    return [...examples].map(([name, code]) => {
      writeFileSync(`${folder}/${name}.ts`, code);
      return `${folder}/${name}.ts`;
    });
  });
  expect(files.length).toBeGreaterThan(20);
  const { config } = ts.readConfigFile('tsconfig.json', (path) => ts.sys.readFile(path)) as {
    config: unknown;
  };
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, process.cwd());
  const program = ts.createProgram(files, {
    ...options,
    noEmit: true,
    // As strict as a new TypeScript project, not more.
    exactOptionalPropertyTypes: false,
    noUnusedLocals: false,
    paths: {
      '@ixylor/persona-server': [`${process.cwd()}/src/index.ts`],
      '@ixylor/persona-server/*': [`${process.cwd()}/src/*.ts`],
    },
  });
  const problems = files.flatMap((file) =>
    ts
      .getPreEmitDiagnostics(program, program.getSourceFile(file.replaceAll('\\', '/')))
      .map(
        ({ messageText }) =>
          `${file.slice(FOLDER.length)}: ${ts.flattenDiagnosticMessageText(messageText, ' ')}`,
      ),
  );
  expect(problems).toEqual([]);
}, 60_000);
