# Security policy

## Supported versions

Ixylor Persona is in alpha. Security fixes are made on the latest release only.

| Version | Supported |
| ------- | --------- |
| 0.4.x   | Yes       |

## Reporting a vulnerability

Please do **not** open a public issue for security problems.

Report privately through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability** ([direct link](https://github.com/ixylor/persona/security/advisories/new)).
Include the affected package and version, steps to reproduce, and the impact you expect.

You can expect an acknowledgement within a few days. Once a fix is ready we publish a patched release and a
security advisory, and credit you unless you prefer otherwise.

## Scope

Issues we especially want to hear about:

- Provider API keys, the brain secret or the Tavus callback secret reaching the browser or logs
- Bypassing the per-session bearer token on session routes
- Forged or replayed Tavus webhooks being accepted
- A session started by one user being controlled or ended by another
- Cleanup (`kill-all`, the orphan sweeper) stopping provider sessions that the SDK did not create

## Deployment notes

- Keep `ANAM_API_KEY`, `TAVUS_API_KEY`, `PERSONA_BRAIN_SECRET` and `PERSONA_TAVUS_CALLBACK_SECRET` on the server only.
- Use long random values for both secrets, and rotate them if they leak.
- Use the `authorize` hook on `PersonaServer` to decide who may start a session.
- Serve the brain endpoint over HTTPS only.
