/** Counterpart of `test_logging_audit.py`, and the text and JSON output. */
import { describe, expect, it, vi } from 'vitest';
import { consoleLogger, jsonEntry } from '../src/logging';
import { ANAM_ID, build } from './kit';

describe('lifecycle of a call', () => {
  it('is logged completely, without secrets', async () => {
    const h = await build();
    const call = await h.call({ metadata: { note: 'private-note' } });
    await call.ask('private words');
    await call.failover('anam');
    await call.post('end');
    for (const name of [
      'session.created',
      'provider.start.requested',
      'provider.start.ok',
      'provider.stop.requested',
      'provider.stop.ok',
      'failover.triggered',
      'failover.completed',
      'session.ended',
      'brain.turn.started',
      'brain.turn.completed',
      'brain.completed',
    ])
      expect(h.logs.names()).toContain(name);
    for (const secret of [
      'brain-secret',
      'callback-secret',
      call.token,
      'tok1',
      'private',
      'coach',
    ])
      expect(h.logs.text).not.toContain(secret);
  });

  it('has a stop for every start', async () => {
    const h = await build();
    const call = await h.call();
    h.anam.owned.set(ANAM_ID, call.id);
    await call.register();
    await call.failover('anam');
    await call.post('end');
    const about = (event: string): unknown[] =>
      h.logs.all(event).map(({ fields }) => [fields.session_id, fields.provider, fields.attempt]);
    expect(about('provider.start.ok')).toEqual([
      [call.id, 'anam', 1],
      [call.id, 'tavus', 2],
    ]);
    expect(about('provider.stop.ok')).toEqual(about('provider.start.ok'));
    expect([h.anam.stopped, h.tavus.stopped]).toEqual([[ANAM_ID], ['c1']]);
  });
});

describe('output', () => {
  const written = (work: () => void): string => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      work();
      return write.mock.calls.map(([text]) => String(text)).join('');
    } finally {
      write.mockRestore();
    }
  };

  it('is JSON with the names of the Python server', () => {
    const entry: unknown = JSON.parse(
      jsonEntry('warn', 'a.b', { event: 'a.b', session_id: 's', attempt: 2, reason: 'stall' }),
    );
    expect(entry).toEqual({
      level: 'WARNING',
      message: 'a.b',
      event: 'a.b',
      session_id: 's',
      provider: null,
      attempt: 2,
      reason: 'stall',
    });
  });

  it('drops what is not known to be safe', () => {
    const entry = jsonEntry('error', 'x', {
      text: 'user text',
      reason: 'free text with spaces',
      kind: 'x'.repeat(65),
      count: NaN,
      tried: ['a', 'not safe'],
      status: 3,
      sticky: false,
      hook: { secret: 1 },
    });
    expect(JSON.parse(entry)).toEqual({
      level: 'ERROR',
      message: 'x',
      event: null,
      session_id: null,
      provider: null,
      attempt: null,
      status: 3,
      sticky: false,
    });
  });

  it('is one line per entry, from the wanted level on', () => {
    const text = written(() => {
      const logger = consoleLogger();
      logger.log('info', 'hidden', {});
      logger.log('warn', 'shown', {
        provider: 'anam',
        attempt: 1,
        reason: 'stall',
        body: 'private',
      });
    });
    expect(text).toBe('ixylor-persona WARNING shown provider=anam reason=stall\n');
    const json = written(() => {
      consoleLogger({ level: 'debug', json: true }).log('debug', 'low', {});
    });
    expect(JSON.parse(json)).toMatchObject({ level: 'DEBUG', message: 'low' });
  });
});
