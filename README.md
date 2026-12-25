# Ixylor Persona

Add real-time Anam or Tavus avatar conversations to your app. Use your own LLM with SDK model fallback or let the avatar provider run its own LLM. The SDK manages provider failover, browser media, session limits and cleanup.

The backend comes in Python (FastAPI) and Node.js. Both use the same routes and browser packages. Choose Python if you need several servers with Redis. Node.js runs as one process for now.

Browser Start prepares a working microphone, calls your authenticated endpoint to create a session grant, then connects. For a direct grant, call `await client.prepareMicrophone()` before the endpoint request and `await client.connect({ grant })` afterward. `connect({ createSession })` and `<PersonaRoom createSession={...} />` perform that order automatically.

| Package                  | Runs in          | Guide                                               |
| ------------------------ | ---------------- | --------------------------------------------------- |
| `ixylor-persona`         | Python / FastAPI | [Server SDK](packages/python/README.md)             |
| `@ixylor/persona-server` | Node.js          | [Server SDK for Node.js](packages/server/README.md) |
| `@ixylor/persona`        | Browser          | [Browser SDK](packages/client/README.md)            |
| `@ixylor/persona-react`  | React            | [React room and hooks](packages/react/README.md)    |

[Quick start](https://ixylor-persona.vercel.app/docs/quick-start) · [Documentation](https://ixylor-persona.vercel.app/docs) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)

Connection drops can rejoin the same provider. Apps can subscribe to connection and time-limit events, and the React room has notices for both. See [Failover and recovery](https://ixylor-persona.vercel.app/docs/failover#when-the-connection-drops).
