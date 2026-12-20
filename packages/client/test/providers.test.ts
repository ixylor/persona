// @vitest-environment jsdom
/**
 * Review 3 R18: provider names live in one module. Adding a third (synthetic) provider there
 * is enough for grant validation, adapter selection, automatic failover and manual switch
 * targets: no other module repeats the names or branches on `anam` versus `tavus`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeAdapter, PersonaClient } from '../src';
import type { AdapterFactory, PersonaSession, ProviderName, SessionGrant } from '../src';
import { AnamAdapter } from '../src/adapters/anam';
import { TavusAdapter } from '../src/adapters/tavus';
import { PROVIDER_NAMES, defaultAdapterFactories } from '../src/providers';

vi.mock('../src/providers', async (importOriginal) => {
  const registry = await importOriginal<typeof import('../src/providers')>();
  const names = ['anam', 'tavus', 'synthetic'] as const;
  return {
    ...registry,
    PROVIDER_NAMES: names,
    PROVIDER_REGISTRY: {
      ...registry.PROVIDER_REGISTRY,
      synthetic: { credentialFields: ['ticket'] },
    },
    isProviderName: (value: unknown) =>
      typeof value === 'string' && (names as readonly string[]).includes(value),
  };
});

/** The synthetic provider's wire name, typed as the (mocked) union member. */
const synthetic = 'synthetic' as ProviderName;
const base: SessionGrant = {
  session_id: 'ps_three',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus', synthetic],
  credentials: { type: 'anam', session_token: 'short-lived' },
  client_config: {
    start_timeout_ms: 1000,
    media_stall_ms: 60000,
    input_mode: 'hands_free',
    camera_to_provider: false,
  },
};
const syntheticGrant = (attempt: number, remaining: ProviderName[]): unknown => ({
  ...base,
  provider: synthetic,
  attempt,
  remaining,
  credentials: { type: synthetic, ticket: 't-1' },
});
const ok = (value: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: () => Promise.resolve(value) }) as Response;
let session: PersonaSession | undefined;
let failoverReply: () => unknown;
let fetcher: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>;

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(() =>
        Promise.resolve({
          getTracks: () => [],
          getAudioTracks: () => [{ stop: () => undefined }],
          getVideoTracks: () => [],
          clone() {
            return this;
          },
        } as unknown as MediaStream),
      ),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  failoverReply = () => syntheticGrant(2, []);
  fetcher = vi.fn((url: string) => {
    if (url.endsWith('/sessions')) return Promise.resolve(ok(base));
    if (url.endsWith('/failover')) return Promise.resolve(ok(failoverReply()));
    return Promise.resolve(ok(undefined, 204));
  });
});
afterEach(async () => {
  if (session && session.getState() !== 'ended') await session.end();
  session = undefined;
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
function client(factories: Record<string, AdapterFactory>): PersonaClient {
  return new PersonaClient({
    baseUrl: '/persona',
    fetch: fetcher as unknown as typeof fetch,
    adapterFactories: factories,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
}

describe('R18: provider names come from one module', () => {
  it('constructs the default adapter registered for each built-in provider', () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const factories = defaultAdapterFactories(logger);
    expect(factories.anam?.()).toBeInstanceOf(AnamAdapter);
    expect(factories.tavus?.()).toBeInstanceOf(TavusAdapter);
  });
  it('knows the third provider only through the mocked list', () => {
    expect(PROVIDER_NAMES).toContain('synthetic');
  });
  it('fails over to a third provider and starts its own adapter', async () => {
    const third = new FakeAdapter();
    session = await client({
      anam: () => new FakeAdapter({ start: 'failure' }),
      tavus: () => new FakeAdapter(),
      synthetic: () => third,
    }).connect({ persona: 'coach' });
    expect(session.getActiveProvider()).toBe('synthetic');
    expect(third.calls).toContain('start');
    expect(session.getState()).toBe('live');
  });
  it('offers the third provider as a manual switch target from the grant', async () => {
    session = await client({
      anam: () => new FakeAdapter(),
      synthetic: () => new FakeAdapter(),
    }).connect({ persona: 'coach' });
    expect(session.getRemainingProviders()).toEqual(['tavus', 'synthetic']);
    await session.switchProvider(synthetic);
    expect(session.getActiveProvider()).toBe('synthetic');
  });
  it('treats a provider without a registered adapter as a start failure', async () => {
    failoverReply = () => ({ ...base, attempt: 2, remaining: [] });
    const failovers: string[] = [];
    let first = true;
    fetcher.mockImplementation((url: string) => {
      if (url.endsWith('/sessions')) return Promise.resolve(ok(syntheticGrant(1, ['anam'])));
      if (url.endsWith('/failover')) return Promise.resolve(ok(failoverReply()));
      return Promise.resolve(ok(undefined, 204));
    });
    session = await client({
      anam: () => {
        first = false;
        return new FakeAdapter();
      },
    }).connect({
      persona: 'coach',
      onSession: (created) => created.on('failover', (event) => failovers.push(event.reason)),
    });
    expect(first).toBe(false);
    expect(failovers).toEqual(['start_failure']);
    expect(session.getActiveProvider()).toBe('anam');
  });
  it('rejects grant credentials that do not match the provider', async () => {
    fetcher.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/sessions')
          ? ok({ ...(syntheticGrant(1, []) as object), credentials: { type: 'synthetic' } })
          : ok(undefined, 204),
      ),
    );
    await expect(client({}).connect({ persona: 'coach' })).rejects.toMatchObject({
      code: 'invalid_grant',
    });
  });
});
