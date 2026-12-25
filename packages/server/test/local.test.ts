/** Counterpart of `test_local_mode.py`. */
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  buildPersona,
  type BuildPersonaOptions,
  type PersonaServer,
  type TranscriptTurn,
} from '../src/index';
import { pttTextHash } from '../src/brain';
import { localPersonaServer, type LocalServerOptions } from '../src/local';
import { errorOf, Logs, send, spoken, type Answer } from './kit';

interface Local {
  server: PersonaServer;
  id: string;
  token: string;
  /** Secret id of the call, as the browser gets it. */
  call: string;
  say: (body?: object, headers?: Record<string, string>, from?: string) => Promise<Answer>;
}

async function local(
  options: LocalServerOptions = {},
  persona: BuildPersonaOptions = {},
): Promise<Local> {
  const server = localPersonaServer({ logger: new Logs(), ...options }, {});
  await server.start();
  onTestFinished(() => server.stop());
  const grant = await server.createSession(
    buildPersona({
      prompt: 'Be brief.',
      providers: ['anam'],
      anam: { avatarId: 'any', voiceId: 'any' },
      ...persona,
    }),
    { userId: 'u1' },
  );
  const { credentials } = grant;
  const call =
    credentials.type === 'anam' ? credentials.session_token : credentials.conversation_id;
  return {
    server,
    id: grant.sessionId,
    token: grant.clientToken,
    call,
    say: (body = {}, headers = {}, from = '127.0.0.1') =>
      send(
        server,
        'POST',
        '/local/say',
        { json: { call, text: 'Hi', ...body }, headers: { host: 'localhost:8000', ...headers } },
        from,
      ),
  };
}

describe('local mode', () => {
  it('answers what the user types with the brain of the application', async () => {
    const heard: TranscriptTurn[] = [];
    const l = await local({
      async *brain(ctx) {
        yield `${ctx.persona.prompt} ${ctx.messages.at(-1)?.content ?? ''}!`;
      },
      onTranscript: (_, turn) => void heard.push(turn),
    });
    expect(spoken(await l.say())).toBe('Be brief. Hi!');
    await l.server.calls.core.hooks.idle();
    expect(heard.map(({ role, text }) => [role, text])).toEqual([
      ['user', 'Hi'],
      ['assistant', 'Be brief. Hi!'],
    ]);
  });

  it('repeats the words without a brain, also for Tavus', async () => {
    const l = await local({}, { providers: ['tavus'], tavus: { faceId: 'any' } });
    expect(spoken(await l.say())).toBe('You said: Hi');
  });

  it('takes built-in models', async () => {
    const l = await local({
      brains: {
        async *mine() {
          yield 'From the model';
        },
      },
      brainOrder: ['mine'],
    });
    expect(spoken(await l.say())).toBe('From the model');
  });

  it('needs a committed turn in push to talk', async () => {
    const l = await local({}, { inputMode: 'push_to_talk' });
    expect(spoken(await l.say())).toBe('');
    await send(l.server, 'POST', `/sessions/${l.id}/turn`, {
      token: l.token,
      json: { action: 'commit', turn_id: 'turn-0001', text_sha256: pttTextHash('Hi') },
    });
    expect(spoken(await l.say())).toBe('You said: Hi');
  });

  it.each(['ANAM_API_KEY', 'TAVUS_API_KEY'])('refuses to start next to %s', (name) => {
    expect(() => localPersonaServer({}, { [name]: 'real' })).toThrow(/refuses to start/);
  });

  it('refuses options for providers', () => {
    expect(() => localPersonaServer({ anamApiKey: 'real' } as LocalServerOptions, {})).toThrow(
      /anamApiKey/,
    );
  });

  it('warns that it is not for production', () => {
    const logger = new Logs();
    localPersonaServer({ logger }, {});
    expect(logger.has('local_mode.enabled')).toBe(true);
  });

  it.each([
    [{}, '203.0.113.7'],
    [{}, ''],
    [{ host: 'evil.example' }, '127.0.0.1'],
    [{ 'x-forwarded-for': '203.0.113.7' }, '127.0.0.1'],
    [{ 'x-forwarded-for': '127.0.0.1, 203.0.113.7' }, '::1'],
  ])('refuses %j from %j', async (headers, from) => {
    const answer = await (await local()).say({}, headers, from);
    expect([answer.status, errorOf(answer)]).toEqual([403, 'local_only']);
  });

  it.each([
    [{ 'x-forwarded-for': '::1' }, '127.0.0.1'],
    [{ 'x-forwarded-for': '::ffff:127.0.0.1' }, '::ffff:127.0.0.1'],
    [{ host: '[::1]:8000' }, '::1'],
    [{ host: 'app.localhost' }, '127.0.0.1'],
  ])('accepts %j from %j', async (headers, from) => {
    expect((await (await local()).say({}, headers, from)).status).toBe(200);
  });

  it('needs the secret id of a running call', async () => {
    const l = await local();
    expect(l.call).not.toContain(l.id);
    expect((await l.say({ call: l.id })).status).toBe(404);
    expect((await l.say({ call: '' })).status).toBe(422);
    await l.server.endSession(l.id);
    expect((await l.say()).status).toBe(404);
  });

  it('keeps the brain route protected and serves the other routes', async () => {
    const { server } = await local();
    expect((await send(server, 'POST', '/brain/chat/completions', { json: {} })).status).toBe(401);
    expect((await send(server, 'GET', '/health')).body).toEqual({ ok: true });
  });
});
