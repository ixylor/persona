/**
 * What the SDK server answers to `POST /turn`: the mode it applied. A mode change applies the
 * requested mode; commits and cancels answer push to talk (the only mode that accepts them).
 */
export function turnAnswer(init?: RequestInit): { ok: true; mode: string } {
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
    action?: string;
    mode?: string;
  };
  return { ok: true, mode: body.action === 'mode' && body.mode ? body.mode : 'push_to_talk' };
}
/** Authorization header of a recorded fetch call (header names are case-insensitive). */
export function authOf(init?: RequestInit): string | undefined {
  return new Headers(init?.headers).get('authorization') ?? undefined;
}
