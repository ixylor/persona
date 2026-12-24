// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import { PersonaClient } from '../../src/client';
import { FakeAdapter } from '../../src/adapters/fake';
import type { SessionGrant } from '../../src/api';
import { ConformanceStream, ConformanceTrack } from '../conformance/adapter.conformance';

const first: SessionGrant = {
  session_id: 'ps_property',
  persona: 'coach',
  provider: 'anam',
  attempt: 1,
  remaining: ['tavus'],
  credentials: { type: 'anam', session_token: 'anam-secret-fixture' },
  client_config: {
    start_timeout_ms: 15000,
    media_stall_ms: 1000,
    input_mode: 'hands_free',
    camera_to_provider: false,
  },
};
const second: SessionGrant = {
  ...first,
  provider: 'tavus',
  attempt: 2,
  remaining: [],
  credentials: {
    type: 'tavus',
    conversation_id: 'c1',
    room_url: 'https://tavus.daily.co/c1',
    meeting_token: 'daily-secret-fixture',
  },
};

describe('session state machine properties', () => {
  it('never overlaps adapters or leaves media, listeners and heartbeats after end', async () => {
    const action = fc.constantFrom('frame', 'failure', 'switch', 'press', 'release', 'tick', 'end');
    await fc.assert(
      fc.property(fc.array(action, { maxLength: 20 }), async (actions) => {
        vi.useFakeTimers();
        ConformanceTrack.all.length = 0;
        Object.defineProperty(globalThis, 'MediaStream', {
          configurable: true,
          value: ConformanceStream,
        });
        const original = new ConformanceStream([new ConformanceTrack()]) as unknown as MediaStream;
        Object.defineProperty(navigator, 'mediaDevices', {
          configurable: true,
          value: {
            getUserMedia: () => Promise.resolve(original),
            enumerateDevices: () => Promise.resolve([]),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          },
        });
        let active = 0;
        let maximum = 0;
        const make = (): FakeAdapter => {
          const adapter = new FakeAdapter();
          const start = adapter.start.bind(adapter);
          const stop = adapter.stop.bind(adapter);
          let running = false;
          adapter.start = (credentials, context) => {
            running = true;
            active++;
            maximum = Math.max(maximum, active);
            return start(credentials, context);
          };
          adapter.stop = () => {
            if (running) {
              running = false;
              active--;
            }
            return stop();
          };
          return adapter;
        };
        const anam = make();
        const tavus = make();
        const failoverFrom: string[] = [];
        let heartbeats = 0;
        const fetcher = vi.fn((url: string, options?: RequestInit) => {
          if (url.endsWith('/sessions'))
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve(first),
            } as Response);
          if (url.endsWith('/heartbeat')) heartbeats++;
          if (url.endsWith('/failover')) {
            const body: unknown = JSON.parse(
              typeof options?.body === 'string' ? options.body : '{}',
            );
            const from =
              typeof body === 'object' && body !== null && 'from_provider' in body
                ? body.from_provider
                : undefined;
            failoverFrom.push(String(from));
            return Promise.resolve(
              from === 'anam'
                ? ({ ok: true, status: 200, json: () => Promise.resolve(second) } as Response)
                : ({
                    ok: false,
                    status: 409,
                    json: () => Promise.resolve({ error: 'no_provider_left' }),
                  } as Response),
            );
          }
          return Promise.resolve({ ok: true, status: 204 } as Response);
        });
        const add = vi.spyOn(window, 'addEventListener');
        const remove = vi.spyOn(window, 'removeEventListener');
        const client = new PersonaClient({
          baseUrl: '/persona',
          fetch: fetcher as unknown as typeof fetch,
          adapterFactories: { anam: () => anam, tavus: () => tavus },
          logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
        const session = await client.connect({ persona: 'coach' });
        await session.setInputMode('push_to_talk');
        for (const step of actions) {
          if (step === 'end') {
            await session.end();
            continue;
          }
          if (session.getState() === 'ended') continue;
          if (step === 'frame')
            (session.getActiveProvider() === 'anam' ? anam : tavus).emit('videoFrame', undefined);
          if (step === 'failure')
            (session.getActiveProvider() === 'anam' ? anam : tavus).emit('failure', {
              provider: session.getActiveProvider(),
              kind: 'transport_failure',
            });
          if (step === 'switch') {
            await session.switchProvider().catch((cause: unknown) => {
              expect(cause).toMatchObject({ code: 'no_provider_left' });
            });
          }
          if (step === 'press') session.pushToTalk(true);
          if (step === 'release') session.pushToTalk(false);
          if (step === 'tick') await vi.advanceTimersByTimeAsync(500);
        }
        await session.end();
        const beatsAtEnd = heartbeats;
        await vi.advanceTimersByTimeAsync(30000);
        expect(maximum).toBeLessThanOrEqual(1);
        expect(active).toBe(0);
        expect(failoverFrom.filter((provider) => provider === 'anam')).toHaveLength(
          Math.min(1, failoverFrom.length),
        );
        expect(heartbeats).toBe(beatsAtEnd);
        expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        const added = add.mock.calls.filter((call) => call[0] === 'pagehide').length;
        const removed = remove.mock.calls.filter((call) => call[0] === 'pagehide').length;
        expect(removed).toBe(added);
        add.mockRestore();
        remove.mockRestore();
        vi.useRealTimers();
      }),
      { numRuns: 40, seed: 32411 },
    );
  });
});
