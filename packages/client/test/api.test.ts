// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Api } from '../src/api';
import type { SessionGrant } from '../src/api';

const grant: SessionGrant = {
  session_id: 'ps_1',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  credentials: { type: 'anam', session_token: 'short-lived' },
  client_config: {
    start_timeout_ms: 15000,
    media_stall_ms: 8000,
    input_mode: 'hands_free',
    camera_to_provider: false,
  },
};
function reply(value: unknown, status = 200): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(value) } as Response;
}
let request: ReturnType<typeof vi.fn>;
let api: Api;
beforeEach(() => {
  vi.useFakeTimers();
  request = vi.fn(() => Promise.resolve(reply(grant)));
  api = new Api('/persona', request as unknown as typeof fetch, () => ({ 'X-Test': 'authorized' }));
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('typed session API', () => {
  it('posts metadata and request headers without changing the grant', async () => {
    expect(await api.create('coach', { source: 'test' })).toEqual(grant);
    expect(request).toHaveBeenCalledWith(
      '/persona/sessions',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Test': 'authorized' },
        body: JSON.stringify({ persona: 'coach', metadata: { source: 'test' } }),
      }),
    );
  });
  it('posts encoded failover, provider-session, heartbeat and end routes', async () => {
    request.mockResolvedValue(reply(grant));
    await api.failover('ps/1', 'anam', 'stall', 'tavus');
    expect(request.mock.calls[0]?.[0]).toBe('/persona/sessions/ps%2F1/failover');
    await api.providerSession('ps/1', 'anam', 'a1');
    await api.heartbeat('ps/1');
    await api.end('ps/1');
    expect(request.mock.calls.map((call) => String(call[0]))).toEqual([
      '/persona/sessions/ps%2F1/failover',
      '/persona/sessions/ps%2F1/provider-session',
      '/persona/sessions/ps%2F1/heartbeat',
      '/persona/sessions/ps%2F1/end',
    ]);
  });
  it('accepts empty responses from void routes and 204 responses', async () => {
    request.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.reject(new SyntaxError('empty')),
    });
    await expect(api.end('ps_1')).resolves.toBeUndefined();
    await expect(api.heartbeat('ps_1')).resolves.toBeUndefined();
    await expect(api.providerSession('ps_1', 'anam', 'a1')).resolves.toBeUndefined();
    request.mockResolvedValue({ ok: true, status: 204 });
    await expect(api.end('ps_1')).resolves.toBeUndefined();
  });
  it('maps a network failure to a stable code', async () => {
    request.mockRejectedValue(new TypeError('offline'));
    await expect(api.create('coach')).rejects.toMatchObject({ code: 'network_error' });
  });
  it.each([
    [409, 'no_provider_left'],
    [500, 'server_error'],
    [503, 'server_error'],
  ])('maps HTTP %i to %s', async (status, code) => {
    request.mockResolvedValue(reply({ error: 'unavailable' }, status));
    await expect(api.failover('ps_1', 'anam', 'stall')).rejects.toMatchObject({ code });
  });
  it('surfaces HTTP errors even when the error body is invalid JSON', async () => {
    request.mockResolvedValue({
      ok: false,
      status: 502,
      json: () => Promise.reject(new SyntaxError('invalid')),
    });
    await expect(api.create('coach')).rejects.toMatchObject({ code: 'server_error' });
  });
  it('rejects malformed success JSON with a stable code', async () => {
    request.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.reject(new SyntaxError('invalid')),
    });
    await expect(api.create('coach')).rejects.toMatchObject({ code: 'invalid_response' });
  });
  it.each([
    null,
    [],
    {},
    { ...grant, session_id: '' },
    { ...grant, persona: null },
    { ...grant, provider: 'other' },
    { ...grant, attempt: 0 },
    { ...grant, remaining: ['other'] },
    { ...grant, credentials: { type: 'anam' } },
    { ...grant, provider: 'tavus', credentials: { type: 'tavus', room_url: 5 } },
    { ...grant, client_config: { ...grant.client_config, start_timeout_ms: 0 } },
    {
      ...grant,
      client_config: { ...grant.client_config, media_stall_ms: Number.POSITIVE_INFINITY },
    },
    { ...grant, client_config: { ...grant.client_config, input_mode: 'wrong' } },
    { ...grant, client_config: { ...grant.client_config, camera_to_provider: 'yes' } },
    { ...grant, client_config: { ...grant.client_config, max_session_seconds: 0 } },
    { ...grant, client_config: { ...grant.client_config, ptt: [] } },
  ])('rejects an invalid grant shape %#', async (invalid) => {
    request.mockResolvedValue(reply(invalid));
    await expect(api.create('coach')).rejects.toMatchObject({ code: 'invalid_grant' });
  });
  it('sends the client token as a text/plain beacon body on pagehide', async () => {
    const beacon = vi.fn<(url: string, body: Blob) => boolean>(() => true);
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
    await api.beacon('ps/1', 'tok-1');
    expect(beacon).toHaveBeenCalledWith('/persona/sessions/ps%2F1/end', expect.any(Blob));
    const body = beacon.mock.calls[0]?.[1];
    expect(body?.type.toLowerCase()).toBe('text/plain;charset=utf-8');
    expect(JSON.parse(await (body as Blob).text())).toEqual({ client_token: 'tok-1' });
    expect(request).not.toHaveBeenCalled();
  });
  it.each([
    ['returns false', () => false],
    [
      'throws',
      () => {
        throw new TypeError('beacon quota');
      },
    ],
  ])('falls back to a keepalive end request when the beacon %s', async (_label, sendBeacon) => {
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: sendBeacon });
    await api.beacon('ps_1', 'tok-1');
    expect(request).toHaveBeenCalledWith('/persona/sessions/ps_1/end', {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        'X-Test': 'authorized',
        Authorization: 'Bearer tok-1',
      },
      body: JSON.stringify({ client_token: 'tok-1' }),
    });
  });
  it('rejects with network_error when the keepalive fallback fails', async () => {
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => false });
    request.mockRejectedValueOnce(new TypeError('offline'));
    await expect(api.beacon('ps_1')).rejects.toMatchObject({ code: 'network_error' });
    request.mockImplementationOnce(() => {
      throw new TypeError('sync failure');
    });
    await expect(api.beacon('ps_1')).rejects.toMatchObject({ code: 'network_error' });
    expect(request.mock.calls[0]?.[1]).toMatchObject({ body: '{}' });
  });
  it('sends the bearer token on every session-scoped route but not on create', async () => {
    await api.create('coach');
    await api.failover('ps_1', 'anam', 'stall', undefined, undefined, 'tok-1');
    await api.providerSession('ps_1', 'anam', 'a1', 'tok-1');
    await api.heartbeat('ps_1', undefined, 'tok-1');
    await api.end('ps_1', 'tok-1');
    const auth = request.mock.calls.map(
      (call) => (call[1] as { headers: Record<string, string> }).headers.Authorization,
    );
    expect(auth).toEqual([
      undefined,
      'Bearer tok-1',
      'Bearer tok-1',
      'Bearer tok-1',
      'Bearer tok-1',
    ]);
  });
  it('maps a 401 to unauthorized', async () => {
    request.mockResolvedValue(reply({ detail: { error: 'unauthorized' } }, 401));
    await expect(api.heartbeat('ps_1', undefined, 'wrong')).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
    });
  });
  it('accepts a grant with a client token and rejects an empty or non-string one', async () => {
    request.mockResolvedValue(reply({ ...grant, client_token: 'tok-1' }));
    expect((await api.create('coach')).client_token).toBe('tok-1');
    for (const client_token of ['', 7]) {
      request.mockResolvedValue(reply({ ...grant, client_token }));
      await expect(api.create('coach')).rejects.toMatchObject({ code: 'invalid_grant' });
    }
  });
});
