/** Code shown on the landing page. Kept in one place so the docs and README stay in step. */
export const snippets = {
  server: `import os
from fastapi import FastAPI
from ixylor_persona import BrainContext, PersonaServer


async def brain(ctx: BrainContext):
    # ctx.messages is the SDK-owned history, including the new user turn.
    async for token in my_llm.stream(system=ctx.persona.prompt, messages=ctx.messages):
        if ctx.cancelled.is_set():
            break
        yield token


server = PersonaServer.from_env(personas="./personas", brain=brain)
app = FastAPI(lifespan=server.lifespan)  # watchdog, sweeper, shutdown drain
app.include_router(server.router, prefix="/persona")`,
  persona: `{
  "name": "coach",
  "prompt": "You are a calm, concise sales coach.",
  "greeting": "Hi, I'm your coach. What are we practising today?",
  "failover": { "order": ["anam", "tavus"] },
  "input": { "mode": "push_to_talk" },
  "max_session_seconds": 900,
  "providers": {
    "anam": { "avatar_id": "<anam-avatar-id>", "voice_id": "<anam-voice-id>" },
    "tavus": {
      "face_id": "<tavus-face-id>",
      "tts": { "engine": "cartesia", "external_voice_id": "<voice-id>" }
    }
  }
}`,
  react: `import { PersonaProvider, PersonaRoom } from '@ixylor/persona-react';
import '@ixylor/persona-react/styles.css';

export function Coach() {
  return (
    <PersonaProvider baseUrl="/persona">
      <PersonaRoom
        persona="coach"
        onTranscript={(turn) => console.log(turn.role, turn.text)}
      />
    </PersonaProvider>
  );
}`,
  setup: `# Once per public URL: registers the Anam custom LLM and a Tavus PAL
ixylor-persona setup --personas ./personas \\
  --public-base-url https://your-tunnel.example.com --dry-run

# Cost safety at any time
ixylor-persona list          # open sessions this SDK created
ixylor-persona kill-all      # end them (asks first)`,
} as const;

/** Install commands per package manager. */
export const installs = [
  { id: 'pip', label: 'pip', side: 'backend', command: 'pip install ixylor-persona' },
  { id: 'uv', label: 'uv', side: 'backend', command: 'uv add ixylor-persona' },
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


server = PersonaServer.from_env(personas="./personas", brain=brain)`,
  builtin: `# pip install 'ixylor-persona[azure,anthropic,google]'
# .env: PERSONA_BRAIN_ORDER=anthropic,azure,google  (+ each LLM's key)

server = PersonaServer.from_env(personas="./personas")
# Claude answers. On an error, timeout or refusal, Azure takes over,
# then Gemini, usually before the avatar has said a word.`,
} as const;
