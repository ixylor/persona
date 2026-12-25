/** The application's own parts fail: its database, its logger, its model clients. */
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AnthropicBrain, InMemoryStore, type Logger, type Session } from '../src/index';
import { build, coach, never, pause, settle } from './kit';

/** A database: every answer takes a while. */
class SlowStore extends InMemoryStore {
  ms = 0;
  override async listActive(): Promise<Session[]> {
    const sessions = await super.listActive();
    await pause(this.ms);
    return sessions;
  }
  override async create(session: Session): Promise<void> {
    await pause(this.ms);
    await super.create(session);
  }
}

describe('a stop while calls start', () => {
  it.each([0, 5, 25, 45])('leaves no paid call behind, after %i ms', async (ms) => {
    const store = new SlowStore();
    const harness = await build({ store, order: ['tavus'], maxConcurrentSessions: 50 });
    store.ms = 20;
    const persona = coach({ failover: { order: ['tavus'] } });
    const starts = Array.from({ length: 5 }, () =>
      harness.server.createSession(persona, { check: 'none' }).then(
        () => 'started',
        (error: unknown) => (error as { code?: string }).code,
      ),
    );
    await pause(ms);
    await harness.server.stop();
    const results = await Promise.all(starts);
    await pause(30);
    expect([...harness.tavus.stopped].sort()).toEqual([...harness.tavus.started].sort());
    for (const result of results) expect(['started', 'server_not_started']).toContain(result);
  });
});

describe('a stop with something that never answers', () => {
  const timings = { shutdownMs: 100, hooksDrainMs: 50 };
  const ends = (stop: Promise<void>): Promise<string> =>
    Promise.race([stop.then(() => 'ended'), pause(5000).then(() => 'hangs')]);

  it('gives a model client up', async () => {
    const model = {
      name: 'm',
      async *stream() {
        yield* [];
      },
      close: () => never,
    };
    const { server } = await build({ brains: { m: model } });
    server.setTimings(timings);
    expect(await ends(server.stop())).toBe('ended');
  });

  it('gives the store up', async () => {
    let isDown = false;
    class Hanging extends InMemoryStore {
      override listActive(): Promise<Session[]> {
        return isDown ? never : super.listActive();
      }
    }
    const { server } = await build({ store: new Hanging() });
    server.setTimings(timings);
    isDown = true;
    expect(await ends(server.stop())).toBe('ended');
  });
});

it('a store outage does not count as the silence of the browsers', async () => {
  let isDown = false;
  class Database extends InMemoryStore {
    override async listActive(): Promise<Session[]> {
      if (isDown) throw new Error('down');
      return super.listActive();
    }
    override async get(id: string): Promise<Session | null> {
      if (isDown) throw new Error('down');
      return super.get(id);
    }
  }
  const harness = await build({ store: new Database(), order: ['tavus'], reconnectSeconds: 0 });
  const call = await harness.call();
  const sweep = (): Promise<void> => harness.server.calls.sweeper.sweepSessions();
  isDown = true;
  for (let round = 0; round < 4; round++) {
    harness.clock.advance(10);
    await expect(sweep()).rejects.toThrow('down');
  }
  isDown = false;
  await sweep(); // comes before the browser's next heartbeat
  expect((await call.session()).status).toBe('active');
  harness.clock.advance(31);
  await sweep();
  expect((await call.session()).status).toBe('ended'); // silence counts again
});

it('a logger that throws ends neither the call nor the process', async () => {
  const unhandled: unknown[] = [];
  const watch = (error: unknown): void => void unhandled.push(error);
  process.on('unhandledRejection', watch);
  onTestFinished(() => void process.off('unhandledRejection', watch));
  const logger: Logger = {
    log() {
      throw new Error('the disk is full');
    },
  };
  const harness = await build({
    logger,
    onSessionEvent: () => {
      throw new Error('a bug in the application');
    },
  });
  const call = await harness.call();
  await settle();
  await pause(30);
  expect((await call.session()).status).toBe('active');
  expect(unhandled).toEqual([]);
});

it.each(['constructor', '__proto__', 'toString'])(
  'a failover from %s is refused as unknown',
  async (name) => {
    const harness = await build();
    const call = await harness.call();
    expect((await call.failover(name)).status).toBe(409);
  },
);

it('AnthropicBrain reads its key from the environment when it gets none', async () => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-test');
  onTestFinished(() => void vi.unstubAllEnvs());
  const brain = new AnthropicBrain();
  await brain.ready();
  expect(brain).toMatchObject({ client: { apiKey: 'sk-test' } });
});
