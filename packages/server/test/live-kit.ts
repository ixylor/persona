/** A server with the real provider adapters, whose APIs are mocked. */
import { onTestFinished } from 'vitest';
import {
  buildPersona,
  PersonaServer,
  type BuildPersonaOptions,
  type Persona,
  type PersonaServerOptions,
  type SessionGrant,
} from '../src/index';
import {
  BRAIN_SECRET,
  Logs,
  MockHttp,
  sayOk,
  send,
  TestClock,
  type Answer,
  type Data,
} from './kit';

export const ANAM = 'https://api.anam.ai/v1';
export const TAVUS = 'https://tavusapi.com/v2';
export const ANAM_TOKEN = `${ANAM}/auth/session-token`;
export const CONVERSATIONS = `${TAVUS}/conversations`;
export const PALS = `${TAVUS}/pals`;
/** A PAL that answers through the server. */
export const OUR_PAL = { layers: { llm: { base_url: 'https://host/persona/brain/v1' } } };
export const ROOM = {
  conversation_id: 'c1',
  conversation_url: 'https://daily/room',
  meeting_token: 'token',
};

/** Provider APIs that know every id the tests use and start every call. */
export function providers(): MockHttp {
  return new MockHttp()
    .on('GET', new RegExp(`^${ANAM}/(avatars|voices|personas)/`), { json: {} })
    .on('GET', `${ANAM}/llms/llm`, { json: { urls: [{ url: 'https://host/persona/brain' }] } })
    .on('GET', `${ANAM}/sessions`, { json: { data: [], meta: { next: null, lastPage: 1 } } })
    .on('POST', ANAM_TOKEN, { json: { sessionToken: 'token' } })
    .on('GET', new RegExp(`^${TAVUS}/replicas/`), { json: { status: 'completed' } })
    .on('GET', `${PALS}/default`, { json: OUR_PAL })
    .on('GET', `${PALS}/runtime`, { json: OUR_PAL })
    .on('GET', PALS, { json: { data: [], total_count: 0 } })
    .on('POST', PALS, { json: { pal_id: 'runtime' } })
    .on('GET', CONVERSATIONS, { json: { data: [], total_count: 0 } })
    .on('GET', new RegExp(`^${CONVERSATIONS}/`), { status: 404 })
    .on('POST', CONVERSATIONS, ({ body }) => ({
      json: (body as Data).test_mode ? { status: 'ended' } : ROOM,
    }))
    .on('POST', new RegExp(`^${CONVERSATIONS}/.+/end$`), {});
}

/** Settings of a server for both providers. */
export const DEPLOYMENT = {
  publicBaseUrl: 'https://host',
  brainSecret: BRAIN_SECRET,
  tavusCallbackSecret: 'callback',
  anamApiKey: 'anam-key',
  anamLlmId: 'llm',
  tavusApiKey: 'tavus-key',
  tavusPalId: 'default',
};

export interface Live {
  server: PersonaServer;
  http: MockHttp;
  clock: TestClock;
  logs: Logs;
  /** Ask for the next provider as the browser of a call. */
  failover: (grant: SessionGrant, from: string, more?: Data) => Promise<Answer>;
  /** Bodies of the paid Tavus calls. */
  rooms: () => Data[];
}

/** A started server with {@link providers}. It is stopped when the test ends. */
export async function live(
  options: PersonaServerOptions & { http?: MockHttp } = {},
): Promise<Live> {
  const { http = providers(), ...rest } = options;
  const [clock, logs] = [new TestClock(), new Logs()];
  const server = new PersonaServer({
    ...(rest.brains || 'brain' in rest ? {} : { brain: sayOk }),
    ...DEPLOYMENT,
    fetch: http.fetch,
    clock: clock.read,
    logger: logs,
    ...rest,
  });
  server.setTimings({ stopRetryMs: [0] });
  await server.start();
  onTestFinished(async () => {
    server.setTimings({ shutdownMs: 500, hooksDrainMs: 50 });
    await server.stop();
  });
  return {
    server,
    http,
    clock,
    logs,
    failover: (grant, from, more = {}) =>
      send(server, 'POST', `/sessions/${grant.sessionId}/failover`, {
        json: { from_provider: from, reason: 'start_failed', ...more },
        token: grant.clientToken,
      }),
    rooms: () =>
      http
        .to('POST', CONVERSATIONS)
        .map(({ body }) => body as Data)
        .filter(({ test_mode: isTest }) => !isTest),
  };
}

/** A persona for both providers. */
export function draft(changes: BuildPersonaOptions = {}): Persona {
  return buildPersona({
    prompt: 'Private prompt',
    providers: ['anam', 'tavus'],
    anam: { avatarId: 'avatar', voiceId: 'voice', language: 'en' },
    tavus: { faceId: 'face' },
    ...changes,
  });
}

/** Tavus settings that need a PAL of their own. */
export const OWN_VOICE = {
  faceId: 'face',
  tts: { engine: 'cartesia', externalVoiceId: 'custom' },
} as const;
export const TAVUS_FIRST: BuildPersonaOptions = { providers: ['tavus', 'anam'] };
