/**
 * What the SDK server answers on routes other than create and failover: `POST /turn` reports
 * the mode it applied (a mode change applies the requested one; commits and cancels answer
 * push to talk), and the other routes answer `{ ok: true }`.
 */
export function answer(url: string, init?: RequestInit): Record<string, unknown> {
  if (!url.endsWith('/turn')) return { ok: true };
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
    action?: string;
    mode?: string;
  };
  return { ok: true, mode: body.action === 'mode' && body.mode ? body.mode : 'push_to_talk' };
}
