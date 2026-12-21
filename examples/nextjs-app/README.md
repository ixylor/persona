# Next.js persona example

## How configuration works

- **One-time deployment setup is in the backend environment and CLI** when using the SDK brain. Hosted provider LLMs skip setup. [Python setup guide](https://github.com/ixylor/persona/tree/main/packages/python#how-configuration-works)
- **Runtime configuration is in app code.** The backend builds each persona from app data and returns a grant. The frontend prepares the microphone on Start, then its `createSession` callback fetches the grant, then connects. The static persona used by this demo is optional. [How configuration works](https://ixylor-persona.vercel.app/docs/quick-start#how-configuration-works)

## Run the demo

Start the FastAPI persona example first. Copy this directory and run `npm install` in it. Set
`PERSONA_SERVER_URL` in `.env.local` to the URL where Next.js can reach FastAPI.

```dotenv
PERSONA_SERVER_URL=http://localhost:8000
```

Run `npm run dev`, open `http://localhost:3000`, and enter the FastAPI server's
`PERSONA_DEMO_ACCESS_KEY` in the room.

The demo uses the static `demo` persona. For session-specific choices, pass `createSession` to
`PersonaRoom` to call your authenticated start endpoint. Read the SDK session ID from `sessionId` in
`usePersonaSession()`. [Runtime personas](https://ixylor-persona.vercel.app/docs/runtime-personas)

The [contributor guide](../../CONTRIBUTING.md) shows how to run both demos against local packages.
