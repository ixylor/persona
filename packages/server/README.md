# @ixylor/persona-server

`@ixylor/persona-server` is the Node.js server SDK for starting, controlling and ending Anam and Tavus avatar sessions. It is written in TypeScript and works with Express, Fastify, Next.js, plain Node.js and every framework that uses web `Request` and `Response`.

```sh
npm install @ixylor/persona-server
```

The server returns a short-lived session grant to [`@ixylor/persona`](https://www.npmjs.com/package/@ixylor/persona) in the browser. Use [`@ixylor/persona-react`](https://www.npmjs.com/package/@ixylor/persona-react) when you want a React room or hooks. It does the same as the Python package [`ixylor-persona`](https://pypi.org/project/ixylor-persona/): the same routes, persona files, environment variables and commands, so the browser packages work with either one. Node.js 22.13 or newer is needed.

## How configuration works

| Step                          | Where it lives                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One-time setup per deployment | For the SDK brain, put provider keys, the public HTTPS URL and secrets in the server environment. Run `npx ixylor-persona setup` once. It creates the Anam LLM and Tavus PAL for the providers you use and prints `ANAM_LLM_ID` and `TAVUS_PAL_ID` to add to the environment. Run `npx ixylor-persona check` to verify readiness. Rerun setup with `--replace` when the public URL, mount prefix or brain secret changes. This is the only integration step that uses the CLI. Provider-hosted deployments skip setup. |
| Everything else at runtime    | Pass deployment settings to `new PersonaServer(...)` or read the same environment with `PersonaServer.fromEnv()`. Configure your own brain function or `brains` and `brainOrder` in code. Build each persona with `buildPersona(...)` and start it with `createSession(...)`. Resolve prompt, provider order, avatar or face, voice, greeting and limits from your customer's request or database. Persona files and environment-based demo persona IDs are optional.                                                  |

### A. Your own LLM through the SDK brain

Use an async generator function, or the built-in Azure OpenAI, Anthropic or Google adapters with a fallback order. Install the package of each model you use: `openai`, `@anthropic-ai/sdk` or `@google/genai`. This path needs a stable public HTTPS origin pointed at your server.

Export `ANAM_API_KEY` and/or `TAVUS_API_KEY`, `PERSONA_PUBLIC_BASE_URL`, `PERSONA_BRAIN_SECRET` and, for Tavus, a separate `PERSONA_TAVUS_CALLBACK_SECRET`. Tavus requires a seed face for the deployment PAL. Supply `TAVUS_DEFAULT_FACE_ID` during setup. Each session chooses its face in code. Start your server so the public origin can reach `/persona/health`, then run:

```sh
npx ixylor-persona setup --public-base-url https://avatar.example.com
# Save the printed IDs in the server environment and restart the server.
npx ixylor-persona check
```

The commands read `.env` in the current folder. The server itself reads only `process.env`: start it with `node --env-file=.env` or load the file yourself.

### B. The provider's own LLM

Use `PersonaServer.fromEnv({ brainMode: 'provider' })` with the relevant provider keys. There is no CLI setup or public URL for the brain. Use one of these resource configurations when calling `buildPersona({ brain: 'provider', ... })`:

- `anam: { avatarId, voiceId, llmId }` uses a built-in or customer-owned Anam LLM with your persona's `prompt`, or with `promptOverride` when set.
- `anam: { personaId }` uses a saved Anam persona's prompt, avatar, voice and LLM. You can override its avatar or voice for a session. The persona `prompt` is never sent to a saved persona. Set `promptOverride` to replace the saved prompt for a session.
- `tavus: { faceId, palId }` uses the hosted PAL's LLM and system prompt. The conversation carries only the SDK's ownership marker as context.

**Prompt boundary.** In SDK mode the persona `prompt` stays on your server and providers receive a placeholder. In a mixed persona, such as a saved Anam persona with an SDK-brain Tavus fallback, the persona `prompt` holds the SDK brain's private instructions. Anam receives a prompt only when the Anam persona is ephemeral (`llmId`) or when `anam.promptOverride` is set.

The provider supplies transcripts. This path gives up the SDK's LLM fallback chain and server-side brain hooks. Provider failover still works. Set `brain: 'sdk'` or `brain: 'provider'` on an individual provider settings object to mix modes in one persona. Configure the SDK brain and its deployment resources for providers using it. Use `PERSONA_BRAIN_MODE=provider` if you want the optional `check` command to confirm the provider-only configuration.

## Add a Start endpoint

This example uses Express 5 (`npm install express`). Save it as `app.ts` and run it as one process. Set a random `APP_SESSION_TOKEN` for this example. Replace the example bearer token with your app's authentication and load the approved preset from your app or database.

```ts
import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import {
  buildPersona,
  PersonaServer,
  SessionStartError,
  type BrainContext,
  type InputMode,
} from '@ixylor/persona-server';
import { toNodeHandler } from '@ixylor/persona-server/node';

const digest = (value: string) => createHash('sha256').update(value).digest();
const appToken = process.env.APP_SESSION_TOKEN;
if (!appToken) throw new Error('Set APP_SESSION_TOKEN');

/** Your own sign-in goes here: the id of the user, or null. */
function userOf(request: express.Request): string | null {
  const given = request.get('authorization')?.replace(/^Bearer /, '') ?? '';
  return timingSafeEqual(digest(given), digest(appToken ?? '')) ? 'example-user' : null;
}

async function* brain(ctx: BrainContext) {
  yield `You said: ${ctx.messages.at(-1)?.content}`;
}

const server = PersonaServer.fromEnv({
  brain,
  authorize: () => null, // only the endpoint below starts calls
  maxSessionsPerUser: 1,
});
await server.start();

const app = express();
app.use(toNodeHandler(server)); // before any body parser

app.post('/api/avatar/start', express.json({ limit: '16kb' }), async (request, response) => {
  const userId = userOf(request);
  if (!userId) {
    response.status(401).json({ error: 'unauthorized' });
    return;
  }
  const { input_mode: inputMode } = (request.body ?? {}) as { input_mode?: InputMode };
  try {
    const persona = buildPersona({
      prompt: 'Keep replies short and friendly.',
      greeting: 'Hello! What would you like to practise?',
      providers: ['anam'],
      anam: { avatarId: 'your-avatar-id', voiceId: 'your-voice-id' },
      maxSessionSeconds: 120,
    });
    response.json(await server.createSession(persona, { userId, inputMode }));
  } catch (error) {
    if (!(error instanceof SessionStartError)) throw error;
    response.status(error.httpStatus).json(error);
  }
});

const http = app.listen(8000);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, async () => {
    await server.stop(); // ends running calls, which cost money
    http.close();
  });
```

`server.start()` cleans up what an earlier run left behind and starts the watchdog that ends abandoned calls. Without it, every start is refused with `server_not_started`. `server.stop()` ends every running call. A stopped server cannot start again: make a new one.

The browser Start sequence is microphone permission and a working track, this endpoint creating the grant, then connection with the grant. Call `client.prepareMicrophone()` before sending the Start request when using `connect({ grant })`. With `connect({ createSession })` or `<PersonaRoom createSession={...} />`, the browser SDK performs pre-flight before calling this endpoint. Denied permission leaves the endpoint untouched.

For path B, use `brainMode: 'provider'` in the server options in place of `brain` and select one of the hosted resources above. The same endpoint, grant and browser code apply. The mounted routes handle heartbeats, failover, turns and end requests.

### Other frameworks

Fastify, version 5. The plugin starts the server and stops it when the app closes. Register it without a `prefix`:

```ts
import fastify from 'fastify';
import { personaPlugin } from '@ixylor/persona-server/fastify';
import { server } from './persona';

const app = fastify();
await app.register(personaPlugin(server));
await app.listen({ port: 8000 });
```

Next.js, as `app/persona/[...path]/route.ts`. The first request starts the server. It needs `next start` on a server or in a container that keeps running, never serverless functions:

```ts
import { toNextHandlers } from '@ixylor/persona-server/next';
import { server } from '../../../persona';

export const runtime = 'nodejs';
export const { GET, POST } = toNextHandlers(server);
```

In Next.js, keep the `PersonaServer` on `globalThis` in development, so a reloaded module does not make a second one. For your own Start route, call `await server.start()` first and return `Response.json(await server.createSession(persona))`. End the running calls when the process ends: in `instrumentation.ts`, await `server.stop()` on `SIGTERM` and then call `process.exit()`. Set `NEXT_MANUAL_SIG_HANDLE=true`, or Next.js ends the process first.

Node's own `http` module, and anything that speaks web `Request` and `Response`:

```ts
import { createServer } from 'node:http';
import { toNodeHandler } from '@ixylor/persona-server/node';
import { server } from './persona';

await server.start();
createServer(toNodeHandler(server)).listen(8000);

// Or, where your framework gives you a web request:
export async function handle(request: Request): Promise<Response | null> {
  return server.handles(request) ? server.fetch(request) : null;
}
```

## API reference

Types below come from the package's own declarations. `BrainMode` is `'sdk' | 'provider'`, `ProviderName` is `'anam' | 'tavus'`, `InputMode` is `'hands_free' | 'push_to_talk'`, `CameraMode` is `'off' | 'optional' | 'required'` and `CheckLevel` is `'none' | 'ids' | 'strict'`. Options are `camelCase` in code. Persona files, HTTP bodies and the `field` of an error are `snake_case`, the same as with the Python package; persona files and plain objects may use either spelling.

| Import                           | Contents                                                                                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `@ixylor/persona-server`         | Everything below.                                                                                              |
| `@ixylor/persona-server/node`    | `toNodeHandler(server)` for `http`, Express and similar.                                                       |
| `@ixylor/persona-server/fastify` | `personaPlugin(server)`.                                                                                       |
| `@ixylor/persona-server/next`    | `toNextHandlers(server)`.                                                                                      |
| `@ixylor/persona-server/local`   | `localPersonaServer(options)`: try your app without provider keys, avatars or cost, only on your own computer. |
| `@ixylor/persona-server/testing` | `FakeProviderAdapter` and `FakeLLM` for your tests.                                                            |

### `new PersonaServer(options)`

| Name                            | Type                                                                      | Default               | Purpose                                                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `personas`                      | `PersonaSource`                                                           | `[]`                  | Optional registered personas: the path of a file or folder, or a list of personas or plain objects.                                                                           |
| `personaLoader`                 | `((name: string) => Promise<Persona \| Record<string, unknown> \| null>)` | None                  | Async lookup for persona names that are not registered. Return a persona, a plain object or null.                                                                             |
| `brain`                         | `Brain`                                                                   | None                  | Your own function that writes the replies, an async generator of text.                                                                                                        |
| `brains`                        | `Readonly<Record<string, Brain \| LLMAdapter>>`                           | None                  | Built-in model adapters or your own functions by name.                                                                                                                        |
| `brainOrder`                    | `readonly string[]`                                                       | None                  | Order in which `brains` are tried. Defaults to Azure, Anthropic, Google, then the others as given.                                                                            |
| `brainOptions`                  | `FallbackOptions`                                                         | None                  | Options for the chain made from `brains`. See the table below.                                                                                                                |
| `brainFirstTokenTimeoutSeconds` | `number \| null`                                                          | `null`                | Longest wait for the first text of a reply. Null leaves this server-level limit off.                                                                                          |
| `brainIdleTimeoutSeconds`       | `number \| null`                                                          | `null`                | Longest wait between two pieces of a reply. Null leaves this server-level limit off.                                                                                          |
| `brainMode`                     | `BrainMode`                                                               | `'sdk'`               | Default brain mode for personas. Provider mode supports a server without its own brain.                                                                                       |
| `publicBaseUrl`                 | `string \| null`                                                          | `null`                | Public HTTPS origin for the SDK brain and Tavus callbacks.                                                                                                                    |
| `anamApiKey`                    | `string \| null`                                                          | `null`                | Server-only Anam API key.                                                                                                                                                     |
| `tavusApiKey`                   | `string \| null`                                                          | `null`                | Server-only Tavus API key.                                                                                                                                                    |
| `providerOrder`                 | `readonly string[] \| null`                                               | `null`                | Provider order for personas that inherit it. Defaults to the enabled providers, Anam first.                                                                                   |
| `brainSecret`                   | `string \| null`                                                          | `null`                | Shared bearer secret for SDK brain requests.                                                                                                                                  |
| `tavusCallbackSecret`           | `string \| null`                                                          | `null`                | Secret used to verify Tavus signatures. Required for Tavus with the SDK brain.                                                                                                |
| `anamLlmId`                     | `string \| null`                                                          | `null`                | The deployment's registered Anam SDK LLM ID.                                                                                                                                  |
| `tavusPalId`                    | `string \| null`                                                          | `null`                | Deployment PAL ID for SDK mode when the persona has no explicit PAL.                                                                                                          |
| `anamApiKeyId`                  | `string \| null`                                                          | `null`                | Optional Anam key ID used to scope session discovery.                                                                                                                         |
| `store`                         | `SessionStore`                                                            | `new InMemoryStore()` | Session store. See [`SessionStore`](#sessionstore).                                                                                                                           |
| `onTranscript`                  | `TranscriptHook`                                                          | None                  | Receives `(sessionId, turn)` for every user turn and every complete answer, with their source. A cut-off answer stays in the store with `interrupted: true`.                  |
| `onSessionEvent`                | `EventHook`                                                               | None                  | Receives `(sessionId, event)`. See [Session events](#session-events).                                                                                                         |
| `authorize`                     | `Authorize`                                                               | None                  | Checks the SDK's registered-persona start route. Return what your brain should know about the user, or null to refuse. Throw `HttpError` or a `Response` for your own answer. |
| `prefix`                        | `string`                                                                  | `'/persona'`          | Path below which the routes are mounted.                                                                                                                                      |
| `fetch`                         | `Fetch`                                                                   | `fetch`               | Replaces `fetch` for requests to the providers, for example with a proxy.                                                                                                     |
| `adapters`                      | `Partial<Record<ProviderName, ProviderAdapter>>`                          | None                  | Provider adapters in place of the built-in ones.                                                                                                                              |
| `brainKeepaliveSeconds`         | `number`                                                                  | `10`                  | Interval between SSE keepalives.                                                                                                                                              |
| `heartbeatTimeoutSeconds`       | `number`                                                                  | `30`                  | Seconds without a heartbeat before the watchdog requests a provider stop.                                                                                                     |
| `reconnectSeconds`              | `number`                                                                  | `60`                  | Time to hold the session for a browser that can rejoin. Zero ends the call at the watchdog stop.                                                                              |
| `maxConcurrentSessions`         | `number`                                                                  | `3`                   | Maximum active or unresolved provider attempts across the deployment.                                                                                                         |
| `maxSwitchesPerSession`         | `number`                                                                  | `3`                   | Maximum manual provider switches in one session.                                                                                                                              |
| `maxSessionsPerUser`            | `number \| null`                                                          | `null`                | Optional concurrent session cap per authenticated user ID.                                                                                                                    |
| `devMode`                       | `boolean`                                                                 | `false`               | Use Tavus test conversations.                                                                                                                                                 |
| `logger`                        | `Logger`                                                                  | None                  | Receives every log entry, in place of `logLevel` and `logJson`: `log(level, message, fields)`.                                                                                |
| `logLevel`                      | `LogLevel`                                                                | `'warn'`              | Least level written to standard error: `'debug'`, `'info'`, `'warn'` or `'error'`. With `logJson` the default is `'info'`.                                                    |
| `logJson`                       | `boolean`                                                                 | `false`               | Write the logs as JSON lines.                                                                                                                                                 |
| `clock`                         | `Clock`                                                                   | `() => new Date()`    | Clock for deadlines and caches, replaceable in tests.                                                                                                                         |
| `preflightTimeoutSeconds`       | `number`                                                                  | `8`                   | Time limit for the checks with each provider before a call.                                                                                                                   |

An invalid option throws `ConfigError`.

### `brainOptions` keys

| Name                       | Type             | Default                                   | Purpose                                                                                      |
| -------------------------- | ---------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------- |
| `holdBackWords`            | `number`         | `3`                                       | Words held back before speaking, so a failing model can still be replaced silently.          |
| `holdBackMaxSeconds`       | `number`         | `0.6`                                     | Longest hold-back before the held words are spoken.                                          |
| `firstTokenTimeoutSeconds` | `number`         | `6`                                       | Wait for a model's first text before trying the next model.                                  |
| `idleTimeoutSeconds`       | `number`         | `10`                                      | Longest gap in a reply before trying the next model.                                         |
| `breakerThreshold`         | `number`         | `3`                                       | Consecutive failures that open a model's circuit breaker.                                    |
| `breakerCooldownSeconds`   | `number`         | `30`                                      | Time an open circuit skips its model.                                                        |
| `exhaustedLine`            | `string`         | `"Sorry, I can't answer that right now."` | Spoken when every model failed. `PERSONA_BRAIN_EXHAUSTED_LINE` sets it from the environment. |
| `sessionTtlSeconds`        | `number`         | `7200`                                    | Idle time after which per-session brain state is dropped.                                    |
| `maxSessions`              | `number`         | `10000`                                   | Per-session brain states kept in this process.                                               |
| `clock`                    | `(() => number)` | `() => performance.now() / 1000`          | Monotonic seconds, replaceable in tests.                                                     |
| `logger`                   | `Logger`         | None                                      | Defaults to the server's logger.                                                             |

There is no retry option: a failed model is replaced by the next model in `brainOrder`.

### Built-in models

`PersonaServer.fromEnv()` makes them from the environment, in the order of `PERSONA_BRAIN_ORDER`. In code, give them as `brains`:

```ts
import {
  AnthropicBrain,
  AzureOpenAIBrain,
  GoogleBrain,
  PersonaServer,
} from '@ixylor/persona-server';

export const server = PersonaServer.fromEnv({
  brains: {
    claude: new AnthropicBrain({ apiKey: process.env.ANTHROPIC_API_KEY, maxTokens: 400 }),
    gemini: new GoogleBrain({ apiKey: process.env.GEMINI_API_KEY, model: 'your-gemini-model' }),
    azure: new AzureOpenAIBrain({
      endpoint: 'https://your-resource.openai.azure.com',
      deployment: 'your-deployment',
      apiVersion: 'your-api-version',
      apiKey: process.env.AZURE_OPENAI_API_KEY,
    }),
  },
  brainOrder: ['claude', 'gemini', 'azure'],
});
```

| Class              | Options                                                                                                                | Environment                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AzureOpenAIBrain` | `endpoint`, `deployment`, `apiVersion`, `apiKey`, `azureADTokenProvider`, `client`, `name`, `maxTokens`, `temperature` | `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_API_VERSION`, `AZURE_OPENAI_API_KEY`                                                        |
| `AnthropicBrain`   | `model`, `effort`, `maxTokens`, `apiKey`, `client`, `name`                                                             | `ANTHROPIC_API_KEY`, optional `PERSONA_ANTHROPIC_MODEL` and `PERSONA_ANTHROPIC_EFFORT` (`low`, `medium`, `high` or `max`)                                     |
| `GoogleBrain`      | `model`, `apiKey`, `vertexai`, `project`, `location`, `client`, `name`, `maxOutputTokens`                              | `PERSONA_GOOGLE_MODEL` with `GEMINI_API_KEY` or `GOOGLE_API_KEY`, or `GOOGLE_GENAI_USE_VERTEXAI=true` with `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` |

`client` takes your own client of that package. An own adapter is an object with a `name` and `stream(request)`, an async generator of `textDelta(text)` and one `finished(reason)`, that throws `LLMError` when it fails.

### `BrainContext`

What your brain function receives for one reply.

| Name                         | Type                                                    | Purpose                                                                                                                             |
| ---------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `persona`                    | `Persona`                                               | The persona of the call. With a `language`, its `prompt` ends with the instruction to speak it.                                     |
| `sessionId`                  | `string`                                                | The call.                                                                                                                           |
| `messages`                   | `Message[]`                                             | The conversation so far. The last message is the one to answer.                                                                     |
| `metadata`                   | `Record<string, unknown>`                               | Untrusted values from the start of the call, overwritten by the persona's own `metadata`.                                           |
| `auth`                       | `Readonly<Record<string, unknown>> \| null`             | What `authorize` returned, or `{ user_id }` from `createSession`. Read-only.                                                        |
| `provider`                   | `ProviderName`                                          | Provider that speaks the reply.                                                                                                     |
| `signal`                     | `AbortSignal`                                           | Aborts when the reply is no longer wanted: the user interrupted, the call ended or a time limit passed. Give it to your LLM client. |
| `cancelled`                  | `boolean`                                               | True once `signal` has aborted.                                                                                                     |
| `generationId`               | `string`                                                | One id per reply, shared by repeated requests for it.                                                                               |
| `attempt`                    | `number`                                                | Number of the provider attempt.                                                                                                     |
| `perception`                 | `readonly PerceptionItem[] \| null`                     | What Tavus saw and heard in this turn, with `perceptionToBrain`.                                                                    |
| `firstTokenDeadline`         | `number \| null`                                        | Time limit for the first text on the `performance.now()` clock.                                                                     |
| `remainingFirstTokenSeconds` | `() => number \| null`                                  | Seconds left for the first text, or null without a limit.                                                                           |
| `brainOrder`                 | `readonly string[] \| null`                             | The persona's own order of models.                                                                                                  |
| `brainExhaustedLine`         | `string \| null`                                        | The persona's own words for when every model failed.                                                                                |
| `with`                       | `(fields: Partial<BrainContextFields>) => BrainContext` | The same context with some fields replaced, to pass on to another brain.                                                            |

### `PersonaServer` operations

| Name              | Kind          | Purpose                                                                                                                                             |
| ----------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`           | Method        | Clean up after an earlier run and start the watchdog. Await it before you accept requests.                                                          |
| `stop`            | Method        | End every call, stop the providers and release everything, in at most about 15 seconds.                                                             |
| `isStopped`       | Property      | True once `stop` was called: this server cannot start again.                                                                                        |
| `fetch`           | Method        | Answer a web `Request`. The framework adapters use it.                                                                                              |
| `handles`         | Method        | Whether a request is below the mount prefix.                                                                                                        |
| `createSession`   | Method        | Start a session for a validated persona from your own endpoint. See below.                                                                          |
| `listSessions`    | Method        | `await server.listSessions()` returns a `RunningSession` for every session that may still cost money. It does not check who asks. See below.        |
| `endSession`      | Method        | End one session from your own server code, exactly as the browser's end does. It does not check who asks. See below.                                |
| `say`             | Method        | Have the avatar of a running call say exact words, without the LLM. It does not check who asks. See below.                                          |
| `validatePersona` | Method        | Run pre-flight checks without starting a paid session. See below.                                                                                   |
| `setPersona`      | Method        | Validate and register a persona for the SDK start route, replacing one with the same name. Returns a validated copy. Throws for an invalid persona. |
| `removePersona`   | Method        | Remove a registered persona by name. Returns whether it existed. Running sessions keep their own copy.                                              |
| `personas`        | Attribute     | Registered personas by name. Use `setPersona` and `removePersona` to change it.                                                                     |
| `store`           | Attribute     | The session store in use.                                                                                                                           |
| `prefix`          | Attribute     | The mount path.                                                                                                                                     |
| `sweep`           | Method        | Run one heartbeat and orphan cleanup pass now. A started server already does it periodically.                                                       |
| `fromEnv`         | Static method | Build a server from the environment. See below.                                                                                                     |

### `loadPersonas(source, options)`

`source` is the path of a JSON or YAML file or of a folder of them, or a list of personas or plain objects.

| Name            | Type                        | Default | Purpose                                                                                      |
| --------------- | --------------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `available`     | `ReadonlySet<string>`       | None    | Providers with server keys. Inherited orders keep only these; explicit orders must use them. |
| `providerOrder` | `readonly string[]`         | None    | Default order for personas without one. Defaults to Anam, then Tavus.                        |
| `onWarning`     | `(message: string) => void` | None    | Receives warnings, for example about voices that differ. Defaults to a process warning.      |

Returns validated `Persona` objects. Throws `ConfigError` naming the file or index of an invalid entry. In a persona file, the camera setting is `input.camera`. `parsePersona(data)` validates one plain object.

### `PersonaServer.fromEnv(options, env)`

| Name      | Type                   | Default       | Purpose                                                                    |
| --------- | ---------------------- | ------------- | -------------------------------------------------------------------------- |
| `options` | `PersonaServerOptions` | `{}`          | Any option of the constructor. Values given here override the environment. |
| `env`     | `Env`                  | `process.env` | Where the variables are read.                                              |

Reads the provider API keys and deployment IDs, `PERSONA_PUBLIC_BASE_URL`, `PERSONA_BRAIN_SECRET`, `PERSONA_TAVUS_CALLBACK_SECRET`, `PERSONA_PROVIDER_ORDER`, `PERSONA_BRAIN_MODE`, `PERSONA_BRAIN_FIRST_TOKEN_TIMEOUT_SECONDS`, `PERSONA_BRAIN_IDLE_TIMEOUT_SECONDS`, `PERSONA_RECONNECT_SECONDS` and optional SDK brain environment settings. When there is no explicit brain, the SDK loads built-in adapters from `PERSONA_BRAIN_ORDER` and their credentials. This also applies with `PERSONA_BRAIN_MODE=provider`, for personas that use the SDK brain on one provider. Without `PERSONA_BRAIN_ORDER`, a provider-mode deployment loads no model adapters.

### `buildPersona(options)`

| Name                  | Type                              | Default        | Purpose                                                                                                                                                                                               |
| --------------------- | --------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`              | `string \| null`                  | `null`         | System prompt for the SDK brain or an ephemeral Anam LLM. Never sent to a saved Anam persona or a hosted Tavus PAL. Built-in model adapters require it; a custom `brain` function may leave it empty. |
| `brain`               | `BrainMode \| null`               | `null`         | Brain mode for the persona. Null inherits the server default.                                                                                                                                         |
| `greeting`            | `string \| null`                  | `null`         | Opening line when supported by the resource. A saved Anam persona supplies its greeting unless overridden.                                                                                            |
| `providers`           | `readonly ProviderName[] \| null` | `null`         | Unique providers in primary-first order. Defaults to inheriting the server's order.                                                                                                                   |
| `anam`                | `AnamSettings \| null`            | `null`         | See [`AnamSettings`](#anamsettings).                                                                                                                                                                  |
| `tavus`               | `TavusSettings \| null`           | `null`         | See [`TavusSettings`](#tavussettings).                                                                                                                                                                |
| `maxSessionSeconds`   | `number`                          | `900`          | Hard session cap from 30 to 3600 seconds.                                                                                                                                                             |
| `endingSoonSeconds`   | `number \| null`                  | `null`         | Seconds before the time limit to warn once, or null to leave it off.                                                                                                                                  |
| `inputMode`           | `InputMode`                       | `'hands_free'` | Initial microphone interaction mode.                                                                                                                                                                  |
| `cameraToProvider`    | `boolean`                         | `false`        | Deprecated alias. `true` means `camera: 'optional'`.                                                                                                                                                  |
| `perceptionToBrain`   | `boolean`                         | `false`        | Allow current-turn Tavus perception in the SDK brain.                                                                                                                                                 |
| `name`                | `string \| null`                  | `null`         | Lowercase letters, digits and hyphens. Defaults to a generated name.                                                                                                                                  |
| `camera`              | `CameraMode \| null`              | `null`         | `'off'`, `'optional'` or `'required'`. Null derives it from `cameraToProvider`. See [Camera](#camera).                                                                                                |
| `language`            | `string \| null`                  | `null`         | Language of the whole call, such as `'es'` or `'pt-BR'`. See [Language](#language).                                                                                                                   |
| `languageInstruction` | `string \| null`                  | `null`         | Replaces the text added to the prompt for `language`. `''` adds nothing and speaks the greeting exactly as written.                                                                                   |
| `idle`                | `boolean \| IdleSettings`         | `false`        | Report a call nobody speaks in, and end it if the silence goes on. `true` uses the defaults of [`IdleSettings`](#idlesettings).                                                                       |

Throws `PersonaConfigError` for an invalid setting or combination.

#### Language

```ts
import { buildPersona } from '@ixylor/persona-server';

export const persona = buildPersona({
  prompt: 'You are a calm sales coach.',
  greeting: 'Hi! What would you like to practise?',
  language: 'es',
  anam: { avatarId: 'your-avatar', voiceId: 'a-voice-that-speaks-spanish' },
});
```

The SDK tells the LLM to speak only that language, in every turn and with every provider. It also translates the greeting and the final line with a built-in LLM (once per server process, at most 4 seconds, and the call starts with the original text if that fails) and sets the provider's speech recognition. It does not change the voice.

- A custom `brain` function gets the instruction at the end of `ctx.persona.prompt` and the code in `ctx.persona.language`. Without a built-in LLM the greeting is spoken as written.
- A saved Anam persona keeps its own prompt and speech recognition language. Set them in Anam Lab.
- An unknown code, or one a provider in the order does not offer, throws `PersonaConfigError` with `field` set to `language`.

All rules are in the [documentation](https://ixylor-persona.vercel.app/docs/personas#language).

#### Camera

Camera input works only with Tavus and perception. Use `perception: 'raven-1'` or `'raven-2'` in the Tavus settings, or an explicit `palId` whose PAL has a perception layer. Pre-flight reads the explicit PAL and rejects one without perception (`tavus_pal_camera_unavailable`); `check: 'none'` skips that lookup. Runtime perception settings cannot be combined with an explicit PAL.

- `'optional'`: Tavus attempts receive the camera. Anam attempts in the same order run without video.
- `'required'`: every provider in the order must accept the camera. An order containing Anam throws `PersonaConfigError` with `field` set to `camera`.
- `'off'` cannot be combined with `cameraToProvider: true`.

`(await server.validatePersona(persona)).camera` and each grant's `clientConfig.camera` report the effective requirement. Both are `'off'` when no remaining provider accepts the camera, for example after pre-flight skipped an unreachable Tavus fallback. Tell your frontend before it starts a session.

### `AnamSettings`

| Name             | Type                                 | Default | Purpose                                                                                                                                                                      |
| ---------------- | ------------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `avatarId`       | `string \| null`                     | `null`  | Avatar ID. Required for ephemeral personas.                                                                                                                                  |
| `voiceId`        | `string \| null`                     | `null`  | Voice ID. Required for ephemeral personas.                                                                                                                                   |
| `llmId`          | `string \| null`                     | `null`  | Provider-mode LLM ID for an ephemeral Anam persona.                                                                                                                          |
| `personaId`      | `string \| null`                     | `null`  | Provider-mode saved Anam persona ID. Supplies avatar, voice, LLM, prompt and greeting. Avatar and voice can be overridden per session, and the prompt with `promptOverride`. |
| `brain`          | `BrainMode \| null`                  | `null`  | Overrides the persona and server brain mode for Anam.                                                                                                                        |
| `promptOverride` | `string \| null`                     | `null`  | Provider mode only. Prompt sent to Anam in place of a saved persona's own prompt, or of the persona `prompt` for an ephemeral persona.                                       |
| `avatarModel`    | `string \| null`                     | `null`  | Optional model override for ephemeral personas.                                                                                                                              |
| `directorNotes`  | `Partial<AnamDirectorNotes> \| null` | `null`  | How a Cara 4 avatar acts.                                                                                                                                                    |
| `language`       | `string \| null`                     | `null`  | Speech recognition language for ephemeral Anam personas only, such as `'en'`. Wins over the persona's `language`.                                                            |
| `voiceSource`    | `VoiceSource \| null`                | `null`  | Origin of an imported voice for failover parity.                                                                                                                             |
| `voiceDetection` | `Partial<VoiceDetection> \| null`    | `null`  | Voice activity and silence settings.                                                                                                                                         |
| `dataRetention`  | `Partial<AnamDataRetention>`         | `{}`    | Anam recording and transcript settings.                                                                                                                                      |

### `IdleSettings`

Passed as `idle` to `buildPersona`. See [End quiet calls](https://ixylor-persona.vercel.app/docs/cost-safety#end-quiet-calls).

| Name              | Type             | Default | Purpose                                                                           |
| ----------------- | ---------------- | ------- | --------------------------------------------------------------------------------- |
| `afterSeconds`    | `number`         | `180`   | Silence before `onSessionEvent` receives `idle`, 10 to 3600 seconds.              |
| `endAfterSeconds` | `number \| null` | `120`   | Further silence before the call is ended, 10 to 3600 seconds. Null never ends it. |

### `VoiceSource`

| Name      | Type                                   | Default  | Purpose                                                                   |
| --------- | -------------------------------------- | -------- | ------------------------------------------------------------------------- |
| `vendor`  | `'elevenlabs' \| 'cartesia' \| 'fish'` | Required | Voice vendor. The older key `provider` is also accepted in persona files. |
| `voiceId` | `string`                               | Required | Vendor voice ID.                                                          |
| `model`   | `string \| null`                       | `null`   | Vendor voice model.                                                       |

### `VoiceDetection`

| Name                              | Type             | Default | Purpose                                                                                                                        |
| --------------------------------- | ---------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `endOfSpeechSensitivity`          | `number \| null` | `null`  | Turn detection sensitivity from 0 to 1.                                                                                        |
| `silenceBeforeAutoEndTurnSeconds` | `number \| null` | `null`  | Silence before ending a turn, 0.5 to 10 seconds.                                                                               |
| `silenceBeforeSessionEndSeconds`  | `number \| null` | `null`  | Silence before provider session end, 30 to 7200 seconds. SDK default in its token request is 180, or 0 (no limit) with `idle`. |
| `silenceBeforeSkipTurnSeconds`    | `number \| null` | `null`  | Silence before Anam prompts the user, 0 to 900 seconds. Unset, the SDK sends 15, or 0 (never) with `idle`. PTT sends zero.     |

### `AnamDirectorNotes`

| Name                      | Type                                                                                                      | Default | Purpose                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------------------- | ------- | --------------------------------------------------------------------- |
| `presetStyle`             | `'neutral' \| 'happy' \| 'warm' \| 'playful' \| 'supportive' \| 'sad' \| 'angry' \| 'distressed' \| null` | `null`  | Ready-made style. Not together with your own prompts.                 |
| `customStylePrompt`       | `string \| null`                                                                                          | `null`  | Your own description of the style, up to 2,000 characters.            |
| `customIdlingStylePrompt` | `string \| null`                                                                                          | `null`  | How the avatar acts while it is not speaking, up to 2,000 characters. |
| `expressivity`            | `number \| null`                                                                                          | `null`  | 0 is subtle, 1 is strongest.                                          |

### `AnamDataRetention`

| Name          | Type      | Default | Purpose                                    |
| ------------- | --------- | ------- | ------------------------------------------ |
| `recording`   | `boolean` | `false` | Store video recording with Anam.           |
| `transcripts` | `boolean` | `true`  | Store Anam transcripts for reconciliation. |

### `TavusSettings`

| Name                 | Type                              | Default    | Purpose                                                                                                                                                                 |
| -------------------- | --------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `faceId`             | `string`                          | Required   | Tavus face ID.                                                                                                                                                          |
| `palId`              | `string \| null`                  | `null`     | Explicit PAL ID, required in provider mode. Explicit IDs cannot be combined with runtime variants. With a camera setting, pre-flight checks the PAL's perception layer. |
| `tts`                | `TavusVoice \| null`              | `null`     | Voice settings for an SDK-managed runtime PAL. Ignored at runtime for file personas with an explicit PAL.                                                               |
| `perception`         | `'off' \| 'raven-1' \| 'raven-2'` | `'off'`    | Perception model for an SDK-managed runtime PAL. Ignored at runtime for file personas with an explicit PAL.                                                             |
| `turnTakingPatience` | `'low' \| 'medium' \| 'high'`     | `'medium'` | Turn-taking tuning for an SDK-managed runtime PAL. Ignored at runtime for file personas with an explicit PAL.                                                           |
| `brain`              | `BrainMode \| null`               | `null`     | Overrides the persona and server brain mode for Tavus.                                                                                                                  |

### `TavusVoice`

| Name              | Type                         | Default  | Purpose                                                              |
| ----------------- | ---------------------------- | -------- | -------------------------------------------------------------------- |
| `engine`          | `'elevenlabs' \| 'cartesia'` | Required | TTS vendor.                                                          |
| `externalVoiceId` | `string`                     | Required | Vendor voice ID.                                                     |
| `model`           | `string \| null`             | `null`   | Optional vendor model.                                               |
| `apiKeyEnv`       | `string \| null`             | `null`   | Name of a server environment variable holding the private voice key. |

### `await server.createSession(persona, options)`

Starts a call and returns a [`SessionGrant`](#sessiongrant). Throws `SessionStartError`.

| Name        | Type                      | Default | Purpose                                                                                                          |
| ----------- | ------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `metadata`  | `Record<string, unknown>` | `{}`    | Application JSON object, up to 8192 UTF-8 bytes.                                                                 |
| `userId`    | `string`                  | None    | Trusted app user ID for per-user limits.                                                                         |
| `inputMode` | `InputMode`               | None    | Overrides the persona's initial input mode.                                                                      |
| `check`     | `CheckLevel`              | `'ids'` | IDs by default. `strict` adds provider and SDK brain probes. `none` skips remote pre-flight for trusted presets. |
| `signal`    | `AbortSignal`             | None    | Gives the start up when it aborts, for example the signal of the request that asked for it.                      |

### `RunningSession`

| Name          | Type                                | Purpose                                                                                      |
| ------------- | ----------------------------------- | -------------------------------------------------------------------------------------------- |
| `sessionId`   | `string`                            | Session ID, as in the grant.                                                                 |
| `userId`      | `string \| null`                    | User ID given to `createSession`, or `user_id` returned by `authorize`, when it is a string. |
| `persona`     | `string`                            | Persona name.                                                                                |
| `provider`    | `ProviderName`                      | Provider of the newest attempt.                                                              |
| `status`      | `'starting' \| 'active' \| 'ended'` | `ended` sessions are listed only while a provider stop is unconfirmed.                       |
| `startedAt`   | `Date`                              | When the session was created.                                                                |
| `deadlineAt`  | `Date \| null`                      | Latest end of the session. Null until pre-flight has passed.                                 |
| `stopPending` | `boolean`                           | True while the server still has to confirm a provider stop.                                  |

### `await server.endSession(sessionId, { reason })`

`reason` defaults to `'ended'`. It is recorded by the call that ends the session, up to 200 characters, and the session's own browser can read it.

Returns `'confirmed'` once every provider attempt is stopped, `'pending'` while the server keeps retrying, or `null` when this server has no such session. It is safe to repeat. The browser ends on its next heartbeat, up to 10 seconds later. Call this and `listSessions` only from code your application protects.

### Session events

`onSessionEvent(sessionId, event)` receives a `SessionEvent`. Its `name` is `started`, `live`, `failover`, `network_lost`, `network_back`, `idle`, `active`, `ending_soon`, `ended`, `error` or `orphan_ended`. The other fields are null where they do not apply. `sessionId` is null for an orphaned provider call of an unknown session.

| Name            | Type                              | Purpose                                                                                                          |
| --------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `name`          | `SessionEventName`                | What happened.                                                                                                   |
| `provider`      | `ProviderName \| null`            | `live` and `failover`: the provider now on the call.                                                             |
| `fromProvider`  | `ProviderName \| null`            | `failover`: the provider before.                                                                                 |
| `reason`        | `string \| null`                  | `ended`: why, for example `idle_timeout`, `deadline` or `heartbeat_lost`. `failover`: what the browser reported. |
| `endsInSeconds` | `number \| null`                  | `idle`, `network_lost` and `ending_soon`: time left. Null when the call goes on.                                 |
| `seconds`       | `number \| null`                  | `ended`: how long the avatar was on screen.                                                                      |
| `providers`     | `readonly ProviderName[] \| null` | `ended`: every provider that was used, in order.                                                                 |

### `TranscriptTurn`

What `onTranscript` receives and the store keeps.

| Name           | Type                                          | Purpose                                                                                                                         |
| -------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `role`         | `'user' \| 'assistant'`                       | Who spoke.                                                                                                                      |
| `text`         | `string`                                      | The words.                                                                                                                      |
| `provider`     | `ProviderName`                                | Provider on the call at that time.                                                                                              |
| `source`       | `'provider' \| 'brain' \| 'client'`           | `brain`: went through this server. `client`: reported by the browser, untrusted. `provider`: read from the provider afterwards. |
| `interrupted`  | `boolean`                                     | True for an answer that was cut off.                                                                                            |
| `ts`           | `Date`                                        | When it was recorded.                                                                                                           |
| `saidBy`       | `'provider' \| 'server' \| 'browser' \| null` | `server` for words from `server.say`, `browser` for words the page had the avatar say.                                          |
| `providerMeta` | `Record<string, unknown> \| null`             | The provider's own timing fields, for the source `provider`.                                                                    |
| `deliveryId`   | `string \| null`                              | Recognises a turn that is delivered again. A store has to keep it.                                                              |

### `await server.say(sessionId, text)`

Has the avatar say exactly these words, up to 1,000 characters.

Returns `true` once the words wait for the call's browser, and `false` when the call is over, 8 lines are waiting or the browser's SDK is older than 0.4.5. Throws `RangeError` for an empty or too long text. `onTranscript` receives the words when they were spoken, with `saidBy: 'server'`. See [Have the avatar say something](https://ixylor-persona.vercel.app/docs/browser-client#have-the-avatar-say-something).

### `await server.validatePersona(persona, check)`

Checks a draft persona without creating a billable session. `check` is `'ids'` by default, as in `createSession`. Returns a `ValidationReport`. Definite errors throw `SessionStartError`.

### `ValidationReport`

| Name         | Type                                                           | Purpose                                                  |
| ------------ | -------------------------------------------------------------- | -------------------------------------------------------- |
| `ok`         | `true`                                                         | True for a successful report.                            |
| `check`      | `CheckLevel`                                                   | Requested validation level.                              |
| `providers`  | `ProviderName[]`                                               | Eligible providers in effective order.                   |
| `primaryLlm` | `string \| null`                                               | First SDK brain in the configured chain, if applicable.  |
| `warnings`   | `{ provider: ProviderName; code: 'preflight_unavailable'; }[]` | Skipped fallback providers.                              |
| `camera`     | `CameraMode`                                                   | Effective camera requirement for the eligible providers. |

### `SessionGrant`

Send it to the browser as JSON, with `response.json(grant)` or `Response.json(grant)`. That writes the `snake_case` form the browser packages read, for example `session_id`. Its fields in code:

| Name                | Type                            | Purpose                                                                                                                                                            |
| ------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sessionId`         | `string`                        | ID shared by all provider attempts in the session.                                                                                                                 |
| `persona`           | `string`                        | Persona name.                                                                                                                                                      |
| `provider`          | `ProviderName`                  | Active provider.                                                                                                                                                   |
| `attempt`           | `number`                        | Current provider attempt number.                                                                                                                                   |
| `remaining`         | `readonly ProviderName[]`       | Providers still available for automatic failover.                                                                                                                  |
| `credentials`       | `Credentials`                   | Anam or Tavus browser credentials. The discriminator is `type`: `anam` carries `session_token`; `tavus` carries `conversation_id`, `room_url` and `meeting_token`. |
| `clientConfig`      | `Readonly<ClientConfig>`        | Startup, media and turn settings for the browser.                                                                                                                  |
| `maxSessionSeconds` | `number`                        | Maximum allowance for the current provider attempt.                                                                                                                |
| `deadlineAt`        | `Date`                          | Absolute session deadline. ISO 8601 when serialized to JSON.                                                                                                       |
| `clientToken`       | `string`                        | Per-session bearer capability, unchanged across failover.                                                                                                          |
| `toJSON`            | `() => Record<string, unknown>` | The grant as the browser packages read it.                                                                                                                         |

### Grant client configuration

| Name               | Type                      | Purpose                                                                                                                                                                                                     |
| ------------------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `startTimeoutMs`   | `number`                  | Startup timeout before failover.                                                                                                                                                                            |
| `mediaStallMs`     | `number`                  | Time without frames before checking the call's connection.                                                                                                                                                  |
| `inputMode`        | `InputMode`               | Initial browser input mode.                                                                                                                                                                                 |
| `cameraToProvider` | `boolean`                 | For older browser SDKs: true unless `camera` is `'off'`.                                                                                                                                                    |
| `camera`           | `CameraMode`              | Effective camera requirement for this session; `'off'` when no provider in the session order accepts the camera.                                                                                            |
| `brainMode`        | `BrainMode`               | Who answers on this attempt. Failover grants carry the new attempt's mode. Only `'sdk'` enforces the push-to-talk commit gate on the server; the browser SDK adapts push-to-talk for `'provider'` attempts. |
| `ptt`              | `Record<string, unknown>` | Provider-specific push-to-talk controls.                                                                                                                                                                    |
| `greeting`         | `boolean`                 | This attempt is expected to speak the opening line.                                                                                                                                                         |

### `SessionStore`

Sessions are kept in memory by default. `new InMemoryStore({ ttlSeconds, tavusPalCachePath, clock })` keeps ended ones for a day; `tavusPalCachePath` is a SQLite file that remembers the PALs made for runtime voices across restarts. Implement `SessionStore` to keep sessions elsewhere. A session is plain data: save every field. A custom store does not make several server processes work together, because limits, running replies and push-to-talk turns stay in one process.

| Method                                           | Purpose                                                                |
| ------------------------------------------------ | ---------------------------------------------------------------------- |
| `create(session)`                                | Add a session.                                                         |
| `get(sessionId)`                                 | The session, or null.                                                  |
| `update(session)`                                | Save a session but keep the stored `history`.                          |
| `appendTurn(sessionId, turn)`                    | Add one turn to the history.                                           |
| `findByProviderSession(providerSessionId)`       | The session one of whose attempts has this provider ID, or null.       |
| `listActive()`                                   | Sessions that may still cost money: not ended, or with `needsCleanup`. |
| `loadTavusPals()`, `saveTavusPal(digest, palId)` | Optional. Remember runtime PALs.                                       |

### `SessionStartError`

| Name         | Type                               | Purpose                                                                                         |
| ------------ | ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| `code`       | `string`                           | Stable machine-readable error code.                                                             |
| `message`    | `string`                           | Safe human-readable explanation.                                                                |
| `provider`   | `ProviderName \| null`             | Provider associated with the error.                                                             |
| `field`      | `string \| null`                   | Configuration or request field associated with the error, in the `snake_case` of persona files. |
| `httpStatus` | `number`                           | HTTP response status to use.                                                                    |
| `details`    | `Record<string, string>[] \| null` | Optional list of bounded string-only objects describing the failure.                            |
| `toJSON`     | `() => Record<string, unknown>`    | A body that is safe to send to the browser.                                                     |

`PersonaConfigError` extends it, with the code `invalid_persona` and the `field` that is invalid. `ConfigError` reports invalid server options or persona files when your server starts.

### Session startup error codes

| Code                                                                                            | HTTP       | Meaning                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_persona`                                                                               | 422        | Persona fields, settings or a combination are incompatible. Inspect `field`.                                                                                                                                                                      |
| `invalid_session_input`                                                                         | 422        | Invalid metadata, user ID, check level or input mode.                                                                                                                                                                                             |
| `anam_unauthorized`, `tavus_unauthorized`                                                       | 422        | The provider rejected the API key (HTTP 401 or 403) during pre-flight. Raised for a fallback provider too.                                                                                                                                        |
| `anam_avatar_not_found`, `anam_voice_not_found`, `anam_llm_not_found`, `anam_persona_not_found` | 422        | Anam returned a missing ID.                                                                                                                                                                                                                       |
| `tavus_face_not_found`, `tavus_pal_not_found`                                                   | 422        | Tavus returned a missing ID.                                                                                                                                                                                                                      |
| `anam_<resource>_invalid`, `tavus_<resource>_invalid`                                           | 422        | The provider rejected a configured ID with another client error, such as 422.                                                                                                                                                                     |
| `tavus_pal_camera_unavailable`                                                                  | 422        | The persona allows the camera, but the explicit PAL has no perception layer.                                                                                                                                                                      |
| `tavus_face_not_ready`                                                                          | 422        | Tavus is still preparing the face.                                                                                                                                                                                                                |
| `anam_llm_foreign`, `tavus_pal_foreign`, `tavus_pal_unowned`                                    | 422        | An SDK brain registration points elsewhere, or ownership of a discovered SDK PAL could not be verified.                                                                                                                                           |
| `tavus_combination_invalid`, `tavus_pal_invalid`                                                | 422        | Tavus rejected the strict face/PAL probe or SDK PAL settings.                                                                                                                                                                                     |
| `brain_unavailable`                                                                             | 422 or 503 | SDK brain configuration is invalid (422) or the strict probe failed (503).                                                                                                                                                                        |
| `deadline_reached`                                                                              | 409        | The remaining allowance is too short for another start.                                                                                                                                                                                           |
| `switch_out_of_time`                                                                            | 409        | Time ran out during a manual switch, after the old provider was stopped. The session has ended.                                                                                                                                                   |
| `budget_exceeded`, `user_session_limit`                                                         | 429        | The deployment or user already has its allowed active sessions.                                                                                                                                                                                   |
| `providers_failed`                                                                              | 502        | Every eligible start attempt failed.                                                                                                                                                                                                              |
| `preflight_unavailable`                                                                         | 503        | Primary lookup timed out, was rate limited (429) or hit a provider server error (5xx). The same failure on a fallback produces a validation warning and removes that provider for this session. Rejected keys and IDs are never treated this way. |
| `tavus_pal_cache_unavailable`, `session_store_unavailable`                                      | 503        | Required persistence could not be read or written.                                                                                                                                                                                                |
| `server_not_started`                                                                            | 503        | `server.start()` has not finished, or the server was stopped.                                                                                                                                                                                     |

`toJSON()` returns `error`, `message` and, when present, `provider`, `field` and `details`. The browser also handles SDK HTTP route errors such as an expired capability. A malformed request body on an SDK route returns HTTP 422 `{"detail": {"error": "invalid_request", "message": ..., "field": ...}}` without echoing submitted values.

### Commands

| Command                                      | Purpose                                                                                                                                 |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `ixylor-persona setup --public-base-url URL` | Register this deployment with Anam and Tavus. Also `--personas PATH`, `--prefix PATH`, `--dry-run`, `--wait-seconds N` and `--replace`. |
| `ixylor-persona check`                       | Check the deployment without starting a call. Also `--public-base-url URL`, `--prefix PATH`, `--brain` and `--verify-brain-secret`.     |
| `ixylor-persona list`                        | List the SDK's open calls.                                                                                                              |
| `ixylor-persona status`                      | Count the SDK's open calls.                                                                                                             |
| `ixylor-persona kill-all`                    | End the SDK's open calls. It asks first, unless you add `--yes`.                                                                        |
| `ixylor-persona export-contracts DIRECTORY`  | Write the JSON schemas of the routes.                                                                                                   |

Every command takes `--env-file PATH`. The exit code is 0 when all went well, 2 when something is wrong or could not be confirmed, and 1 when `kill-all` ended nothing because nobody agreed.

## Going to production

- Serve the browser and API over HTTPS. For the SDK brain, preserve the provider-facing hostname and mount prefix.
- Run a single Node.js process: no cluster mode, no second replica and no serverless functions. The in-memory store, limits and session locks belong to one process. Await `server.start()` and `server.stop()`, and give the process at least 15 seconds to shut down.
- Require application auth on paid starts. Enforce per-user and deployment concurrency and a short session limit. Keep provider keys and session grants out of logs.
- Check that **End** releases the provider session and that abandoned sessions expire via the watchdog. Set provider account limits as well.
- Mount `toNodeHandler(server)` before body parsers and compression: webhooks are verified on their exact bytes, and replies are streamed.

[Server guide](https://ixylor-persona.vercel.app/docs/server) · [Runtime personas](https://ixylor-persona.vercel.app/docs/runtime-personas) · [Deployment](https://ixylor-persona.vercel.app/docs/deployment) · [Cost safety](https://ixylor-persona.vercel.app/docs/cost-safety)
