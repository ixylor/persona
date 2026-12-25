# Node.js persona example

A persona server with Express. It has the same routes as the FastAPI example, so it works with the [Next.js example](../nextjs-app/README.md) without a change.

## How configuration works

- **One-time setup per deployment uses env and the CLI.** This demo uses the SDK brain. Put provider keys, the public HTTPS URL and secrets in env, run `ixylor-persona setup`, and save the resulting `ANAM_LLM_ID` and `TAVUS_PAL_ID`. Verify with `ixylor-persona check` and repeat setup with `--replace` when the public URL, mount prefix or brain secret changes. Provider-hosted apps skip setup and pass their provider LLM, persona or PAL IDs in code.
- **Everything else uses code at runtime.** Configure the server through `new PersonaServer(...)` or `PersonaServer.fromEnv()` and choose a brain function or `brains` and `brainOrder`. In your Start endpoint, use `buildPersona(...)` and `createSession(...)` with prompt, avatar, face, voice, provider order, greeting and limits from app data. The static persona file here is an optional demo preset.

[How configuration works](https://ixylor-persona.vercel.app/docs/quick-start#how-configuration-works) · [Provider-hosted setup](https://ixylor-persona.vercel.app/docs/provider-setup#b-the-providers-own-llm)

## Try it without keys

Copy this directory and run these commands from the copy with Node.js 22.13 or newer. Fake mode replaces both providers with stand-ins and costs nothing.

```sh
npm install
PERSONA_MODE=fake npm start
```

In PowerShell, set `$env:PERSONA_MODE = 'fake'` first. Then start the Next.js example and open `http://localhost:3000`.

## Run the demo with real avatars

Open a tunnel to port 8000 and put its public HTTPS URL in a `.env` file next to `app.ts`. Fill in your provider API keys and generate separate secrets for the brain endpoint, Tavus callbacks and access to the demo room.

```dotenv
ANAM_API_KEY=
TAVUS_API_KEY=
PERSONA_BRAIN_SECRET=
PERSONA_TAVUS_CALLBACK_SECRET=
PERSONA_DEMO_ACCESS_KEY=
PERSONA_PUBLIC_BASE_URL=https://your-tunnel.example.com
ANAM_LLM_ID=
TAVUS_PAL_ID=
```

Start the server in fake mode so that the tunnel can reach `/persona/health`. Keep it running while you register resources with the same HTTPS URL in a second terminal.

```sh
npx ixylor-persona setup --personas ./personas --public-base-url https://your-tunnel.example.com
```

The command reads the `.env` file of the current folder. Save the printed `ANAM_LLM_ID` and `TAVUS_PAL_ID` in it. Then stop the fake server, unset `PERSONA_MODE` and start again.

```sh
npm start
npx ixylor-persona check
```

Start the Next.js example and enter your `PERSONA_DEMO_ACCESS_KEY` in the room. The example allows one call at a time and five starts per minute per address, and it ends each call after 300 seconds. After a call, look at what is still open:

```sh
npx ixylor-persona status
npx ixylor-persona list
```

Behind the proxy of the Next.js example every visitor has the same address, so the limit of five starts counts for all of them together.

## Choose a brain

Leave `PERSONA_BRAIN_ORDER` unset for the local answer in `brains.ts`. To use built-in models, set the order and their keys in `.env`. For example, try Anthropic first and Google second.

```dotenv
PERSONA_BRAIN_ORDER=anthropic,google
ANTHROPIC_API_KEY=
PERSONA_GOOGLE_MODEL=
GEMINI_API_KEY=
```

In real mode the order takes precedence over `PERSONA_BRAIN`. Fake mode uses the local answer even when model keys are configured. To test paid models with fake avatars, set `PERSONA_FAKE_PAID_LLM=1` and `PERSONA_DEMO_ACCESS_KEY`, and send `X-Demo-Access-Key` when you start a call and ask for a reply. Those models receive the conversation and can cost money.

For Azure, add `azure` to the order and set `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_API_VERSION` and `AZURE_OPENAI_API_KEY`. You only need the package of a model you use: `openai`, `@anthropic-ai/sdk` or `@google/genai`.

## Tests

`npm test` runs the example without a network. Inside the repository, build the server package first with `npm run build -w @ixylor/persona-server`.
