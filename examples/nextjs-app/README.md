# Next.js persona example

Start the FastAPI persona example first. Copy this directory and run `npm install` in it. Set
`PERSONA_SERVER_URL` in `.env.local` to the URL where Next.js can reach FastAPI.

```dotenv
PERSONA_SERVER_URL=http://localhost:8000
```

Run `npm run dev`, open `http://localhost:3000`, and enter the FastAPI server's
`PERSONA_DEMO_ACCESS_KEY` in the room.

## Inside this repo

Run these commands from the repository root. npm links both persona SDKs from the local workspaces.

```sh
npm install
npm run build
npm run dev -w ixylor-persona-example-nextjs
```
