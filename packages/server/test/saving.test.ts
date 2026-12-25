/** Counterpart of `test_website_examples.py`: an application that saves conversations. */
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import {
  buildPersona,
  PersonaServer,
  type BrainContext,
  type SessionGrant,
  type TranscriptTurn,
} from '../src/index';
import { localPersonaServer } from '../src/local';
import { FakeProviderAdapter } from '../src/testing';
import { Call, Gate, Harness, Logs, never, Provider, TestClock, type Data } from './kit';

const PROMPT = 'You are a friendly coach. Keep replies short.';

/** The example of the documentation: every turn is saved, and the next call knows the last ones. */
async function savingApp(maxTurns = 20): Promise<{
  db: DatabaseSync;
  prompts: string[];
  speaking: Promise<void>;
  promptFor: (userId: string) => string;
  start: (userId: string) => Promise<Call>;
  saved: () => Promise<void>;
}> {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE calls (session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
    CREATE TABLE turns (
      session_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL
    );
  `);
  const saveTurn = (sessionId: string, turn: TranscriptTurn): void => {
    db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?)').run(
      sessionId,
      turn.role,
      turn.text,
      turn.ts.toISOString(),
    );
  };
  const promptFor = (userId: string): string => {
    const rows = db
      .prepare(
        'SELECT role, text FROM turns JOIN calls USING (session_id)' +
          ' WHERE user_id = ? ORDER BY at DESC, turns.rowid DESC LIMIT ?',
      )
      .all(userId, maxTurns);
    if (rows.length === 0) return PROMPT;
    const earlier = rows
      .reverse()
      .map(({ role, text }) => `${role === 'user' ? 'User' : 'You'}: ${String(text)}`)
      .join('\n');
    return `${PROMPT}\n\nEarlier conversation with this user, oldest first:\n${earlier}`;
  };

  const prompts: string[] = [];
  const speaking = new Gate();
  async function* brain(ctx: BrainContext): AsyncGenerator<string, void> {
    prompts.push(ctx.persona.prompt);
    const said = ctx.messages.at(-1)?.content ?? '';
    if (said === 'first') {
      yield 'Half';
      speaking.open();
      await never;
    }
    yield `Reply to ${said}`;
  }
  const logs = new Logs();
  const server = PersonaServer.fromEnv(
    {
      brain,
      onTranscript: saveTurn,
      authorize: () => null,
      maxSessionsPerUser: 1,
      adapters: { anam: new FakeProviderAdapter('anam') },
      logger: logs,
    },
    { PERSONA_PUBLIC_BASE_URL: 'https://host', PERSONA_BRAIN_SECRET: 'brain-secret' },
  );
  await server.start();
  onTestFinished(async () => {
    await server.stop();
    db.close();
  });
  const clock = new TestClock();
  const browser = new Harness(
    server,
    new Provider('anam'),
    new Provider('tavus'),
    clock,
    logs,
    [],
    [],
  );
  const start = async (userId: string): Promise<Call> => {
    const persona = buildPersona({
      prompt: promptFor(userId),
      providers: ['anam'],
      anam: { avatarId: 'your-avatar-id', voiceId: 'your-voice-id' },
      maxSessionSeconds: 300,
    });
    const grant = await server.createSession(persona, { userId });
    db.prepare('INSERT INTO calls VALUES (?, ?)').run(grant.sessionId, userId);
    return new Call(browser, JSON.parse(JSON.stringify(grant)) as Data);
  };
  return { db, prompts, speaking: speaking.opened, promptFor, start, saved: () => browser.idle() };
}

it('gives saved turns to the next call of the same user only', async () => {
  const app = await savingApp();
  const earlier = await app.start('ada');
  await earlier.ask('My goal is a marathon');
  await app.saved();
  await earlier.post('end');
  for (const user of ['ada', 'bob']) await (await app.start(user)).ask('Hello again');
  expect(app.prompts).toEqual([
    PROMPT,
    `${PROMPT}\n\nEarlier conversation with this user, oldest first:\n` +
      'User: My goal is a marathon\nYou: Reply to My goal is a marathon',
    PROMPT,
  ]);
});

it('gives only the newest turns', async () => {
  const app = await savingApp(2);
  const call = await app.start('ada');
  for (const text of ['one', 'two']) {
    await call.ask(text);
    await app.saved();
  }
  expect(app.promptFor('ada')).toMatch(/oldest first:\nUser: two\nYou: Reply to two$/);
});

it('saves no answer that was cut off, but the store has it', async () => {
  const app = await savingApp();
  const call = await app.start('ada');
  const interrupted = call.ask('first');
  await app.speaking;
  await call.ask('second');
  await interrupted;
  await app.saved();
  await call.post('end');
  expect(app.db.prepare('SELECT role, text FROM turns ORDER BY rowid').all()).toMatchObject([
    { role: 'user', text: 'first' },
    { role: 'user', text: 'second' },
    { role: 'assistant', text: 'Reply to second' },
  ]);
  expect((await call.history()).map(({ text, interrupted: isCut }) => [text, isCut])).toEqual([
    ['first', false],
    ['Half', true],
    ['second', false],
    ['Reply to second', false],
  ]);
});

it('answers in local mode as the example of its page', async () => {
  const server = localPersonaServer({ logger: new Logs() }, {});
  await server.start();
  onTestFinished(() => server.stop());
  const anam = { avatarId: 'any', voiceId: 'any' };
  const grant: SessionGrant = await server.createSession(buildPersona({ prompt: 'Short.', anam }));
  if (grant.credentials.type !== 'anam') throw new Error('Expected Anam');
  const reply = await server.fetch(
    new Request('http://localhost/persona/local/say', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ call: grant.credentials.session_token, text: 'Hello' }),
    }),
    { remoteAddress: '127.0.0.1' },
  );
  expect(await reply.text()).toContain('You said: Hello');
});
