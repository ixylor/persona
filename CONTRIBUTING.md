# Contributing to Ixylor Persona

Thanks for helping. Bug reports, fixes, docs and new provider adapters are all welcome.

## Before you start

- For bugs and small fixes, open a pull request directly or file an issue first.
- For larger changes (new providers, API changes), open a feature request so we can agree on the design first.
- Security problems: follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Repository layout

| Path              | Contents                                                  |
| ----------------- | --------------------------------------------------------- |
| `packages/python` | `ixylor-persona`, the FastAPI server SDK (uv, src layout) |
| `packages/server` | `@ixylor/persona-server`, the Node.js server SDK          |
| `packages/client` | `@ixylor/persona`, the framework-agnostic browser client  |
| `packages/react`  | `@ixylor/persona-react`, React hooks and `<PersonaRoom/>` |
| `contracts`       | JSON schemas shared by server and browser                 |
| `examples`        | Standalone FastAPI and Node.js servers and a Next.js demo |
| `e2e`             | Playwright tests against the examples                     |

## Setup

Requirements: Node.js 22+, Python 3.11+ and [uv](https://docs.astral.sh/uv/).

```sh
npm install
cd packages/python && uv sync
```

## Running the examples against local sources

Copied out of the repo, the examples install the published packages. Inside the repo they use your local code:
the Next.js example is an npm workspace, so its pinned `@ixylor/*` versions resolve to `packages/client` and
`packages/react` (build them first), and the FastAPI example runs from the Python package's environment.

Fake mode replaces both providers with in-process fakes. It exists for tests and end-to-end runs, costs nothing
and needs no keys:

```sh
npm run build
cd examples/fastapi-server
PERSONA_MODE=fake uv run --project ../../packages/python uvicorn app:app --port 8000
```

```sh
npm run dev -w ixylor-persona-example-nextjs
```

The Node.js example has the same routes and the same fake mode. Run it in place of the FastAPI one, after
`npm run build`:

```sh
PERSONA_MODE=fake npm start -w ixylor-persona-example-node
```

`npm run e2e` starts the FastAPI and Next.js servers this way by itself. `npm run e2e:node` runs the same browser
tests against the Node.js server, on ports 8010 and 3010.

## Documentation and demos

The root README links to the three app integration guides. Keep those guides and the website’s API references aligned with exported signatures and types. For site work, run `npm run dev -w ixylor-persona-website` from the root and open localhost on port 3001. The pages live under `website/app/docs`, and navigation is in `website/lib/site.ts`.

The FastAPI demo uses `examples/fastapi-server/personas/demo.json` as an optional static fixture. The Next.js demo proxies SDK routes to the FastAPI origin configured by `PERSONA_SERVER_URL`. Use the [runtime persona example](https://ixylor-persona.vercel.app/docs/runtime-personas) for changes to an application-owned Start endpoint.

## Checks

Run these before opening a pull request. CI runs the same set.

```sh
# Python (from packages/python)
uv run pytest -q --cov=ixylor_persona --cov-branch --cov-fail-under=95
uv run ruff check .
uv run ruff format --check .
uv run mypy
uv run pytest -q ../../examples/fastapi-server/tests

# JavaScript (from the repo root)
npm run format:check
npm run lint
npm run typecheck
npm run test:coverage
npm run build
npm run e2e
npm run e2e:node
```

## Guidelines

- **Security first.** Provider keys and secrets never reach the browser or logs. Compare secrets in constant time
  and verify webhook signatures on the raw body.
- **Tests.** One behaviour per test, with descriptive names. Cover failure paths, not only the happy path. A bug fix
  starts with a failing test. Coverage gates: Python 95 % lines, TypeScript 95 % lines and 90 % branches.
- **No network in tests.** Mock providers at the boundary (`respx` for httpx, `vi.mock` for SDK modules) and use
  fake timers and clocks.
- **Clean up.** Every started provider session is stopped on every path; timers and listeners are always released.
- **Types.** Python is `mypy --strict` clean. TypeScript is `strict`, with no `any`.
- **Public API.** Keep it small and documented. Internal Python names start with `_`; internal TypeScript code is
  not exported. Every public symbol has a docstring or TSDoc comment.
- **Style.** `ruff` (line length 100) for Python, Prettier and ESLint for TypeScript. ESM with named exports.
- **Accessibility.** In the React package use semantic elements, visible focus, labels and full keyboard support.
- **Dependencies.** Avoid new runtime dependencies; explain why in the pull request if one is needed.

## Pull requests

- Keep each pull request focused on one change and describe what it does and how you tested it.
- Update the README when behaviour or public API changes.
- Make sure all checks pass.

## Live provider tests

Tests never call Anam or Tavus by default. Real sessions cost money; if you test against real providers, use your
own keys, keep `max_session_seconds` low, and run `ixylor-persona list` afterwards to confirm nothing is left
running.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
