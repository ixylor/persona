import { expect, it } from 'vitest';
import { PersonaError, type SessionGrant, type TranscriptEvent } from '@ixylor/persona';
import { usePersonaSession, useTranscript } from '../src';
import grantSchema from '../../../contracts/session-grant.json';
import turnSchema from '../../../contracts/transcript-turn.json';
import errorSchema from '../../../contracts/error-body.json';

it('accepts typed fixtures matching the server-generated contract schemas', () => {
  const grant = {
    session_id: 'ps_fixture',
    persona: 'demo',
    provider: 'anam',
    attempt: 1,
    remaining: ['tavus'],
    client_token: 'fixture-token',
    max_session_seconds: 300,
    deadline_at: '2026-12-19T12:05:00+00:00',
    credentials: { type: 'anam', session_token: 'fake' },
    client_config: {
      start_timeout_ms: 1000,
      media_stall_ms: 8000,
      input_mode: 'hands_free',
      camera_to_provider: false,
    },
  } satisfies SessionGrant;
  const turn = {
    id: 'turn1',
    role: 'assistant',
    text: 'Hello',
    final: true,
    interrupted: false,
    provider: 'anam',
    source: 'provider',
    ts: '2026-01-01T00:00:00Z',
  } as const;
  const clientTurn: TranscriptEvent = turn;
  const error = { error: 'mic_permission_denied' };
  expect(grantSchema.required.every((key) => key in grant)).toBe(true);
  expect(turnSchema.required.every((key) => key in turn)).toBe(true);
  expect(clientTurn.text).toBe('Hello');
  expect(errorSchema.required.every((key) => key in error)).toBe(true);
  expect(new PersonaError(error.error, 'Microphone denied').code).toBe(error.error);
  expect(usePersonaSession).toBeTypeOf('function');
  expect(useTranscript).toBeTypeOf('function');
});
