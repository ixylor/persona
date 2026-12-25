/** Code shown on the landing page. Kept in one place so the docs and README stay in step. */
export const snippets = {
  server: `from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, Request
from ixylor_persona import BrainContext, PersonaServer, SessionStartError
from myapp.auth import require_user
from myapp.persona import coach


async def brain(ctx: BrainContext):
    # ctx.messages is the SDK-owned history, including the new user turn.
    async for token in my_llm.stream(system=ctx.persona.prompt, messages=ctx.messages):
        if ctx.cancelled.is_set():
            break
        yield token


async def disable_sdk_start(_request: Request) -> None:
    return None


server = PersonaServer.from_env(brain=brain, authorize=disable_sdk_start)
app = FastAPI(lifespan=server.lifespan)  # watchdog, sweeper, shutdown drain
app.include_router(server.router, prefix="/persona")


@app.post("/api/avatar/start")
async def start(user_id: Annotated[str, Depends(require_user)]):
    try:
        grant = await server.create_session(coach(), user_id=user_id)
    except SessionStartError as error:
        raise HTTPException(error.http_status, detail=error.to_dict()) from None
    return grant.model_dump(mode="json")`,
  node: `import express from 'express';
import { buildPersona, PersonaServer, SessionStartError, type BrainContext } from '@ixylor/persona-server';
import { toNodeHandler } from '@ixylor/persona-server/node';
import { requireUser } from './auth';
import { myLlm } from './llm';

async function* brain(ctx: BrainContext) {
  // ctx.messages is the SDK-owned history, including the new user turn.
  yield* myLlm.stream(ctx.persona.prompt, ctx.messages, { signal: ctx.signal });
}

const server = PersonaServer.fromEnv({ brain, authorize: () => null });
await server.start(); // watchdog and sweeper
process.once('SIGTERM', () => void server.stop()); // ends running calls

const app = express();
app.use(toNodeHandler(server));

app.post('/api/avatar/start', async (request, response) => {
  const userId = await requireUser(request);
  if (!userId) return void response.sendStatus(401);
  try {
    const persona = buildPersona({
      prompt: 'You are a calm, concise sales coach.',
      greeting: 'What are we practising today?',
      providers: ['anam', 'tavus'],
      anam: { avatarId: 'my-avatar-id', voiceId: 'my-voice-id' },
      tavus: { faceId: 'my-face-id' },
      maxSessionSeconds: 300,
    });
    response.json(await server.createSession(persona, { userId }));
  } catch (error) {
    if (!(error instanceof SessionStartError)) throw error;
    response.status(error.httpStatus).json(error);
  }
});
app.listen(8000);`,
  persona: `from ixylor_persona import AnamSettings, TavusSettings, build_persona


def coach():
    # Resolve approved prompt and resource IDs from your app or database.
    return build_persona(
        prompt="You are a calm, concise sales coach.",
        greeting="What are we practising today?",
        providers=["anam", "tavus"],
        anam=AnamSettings(avatar_id="my-avatar-id", voice_id="my-voice-id"),
        tavus=TavusSettings(face_id="my-face-id"),
        max_session_seconds=300,
    )`,
  react: `import { PersonaProvider, PersonaRoom } from '@ixylor/persona-react';
import '@ixylor/persona-react/styles.css';

export function Coach({ appToken }: { appToken: string }) {
  return (
    <PersonaProvider baseUrl="/persona">
      <PersonaRoom
        createSession={() => fetch('/api/avatar/start', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + appToken },
        })}
      />
    </PersonaProvider>
  );
}`,
  setup: `# SDK brain only. Put provider keys, the HTTPS URL and secrets in the server env.
ixylor-persona setup --public-base-url https://avatar.example.com
# Add the printed ANAM_LLM_ID and TAVUS_PAL_ID to the env and restart FastAPI.
ixylor-persona check

# Cost safety at any time
ixylor-persona list          # open sessions this SDK created
ixylor-persona kill-all      # end them (asks first)`,
} as const;

/** Install commands per package manager. */
export const installs = [
  { id: 'pip', label: 'pip', side: 'backend', command: 'pip install ixylor-persona' },
  { id: 'uv', label: 'uv', side: 'backend', command: 'uv add ixylor-persona' },
  {
    id: 'node',
    label: 'Node.js',
    side: 'backend',
    command: 'npm install @ixylor/persona-server',
  },
  {
    id: 'npm',
    label: 'npm',
    side: 'frontend',
    command: 'npm install @ixylor/persona @ixylor/persona-react',
  },
  {
    id: 'pnpm',
    label: 'pnpm',
    side: 'frontend',
    command: 'pnpm add @ixylor/persona @ixylor/persona-react',
  },
] as const;

/** The two ways to answer: your own brain, or built-in LLMs with fallback. */
export const brainSnippets = {
  custom: `async def brain(ctx: BrainContext):
    async for token in my_llm.stream(system=ctx.persona.prompt, messages=ctx.messages):
        yield token


server = PersonaServer.from_env(brain=brain)`,
  builtin: `# pip install 'ixylor-persona[azure,anthropic,google]'
from ixylor_persona import PersonaServer
from ixylor_persona.brains import brains_from_env

server = PersonaServer.from_env(
    brains=brains_from_env(),
    brain_order=["anthropic", "azure", "google"],
)
# Claude answers. On an error, timeout or refusal,
# Azure takes over, then Gemini.`,
} as const;
