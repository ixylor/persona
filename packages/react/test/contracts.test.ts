import { expect, it } from 'vitest';
import Ajv from 'ajv';
import { validateCustomerGrant } from '../../client/src/api';
import grants from './fixtures/session-grants.json';
import { PersonaError, type TranscriptEvent } from '@ixylor/persona';
import { usePersonaSession, useTranscript } from '../src';
import grantSchema from '../../../contracts/session-grant.json';
import turnSchema from '../../../contracts/transcript-turn.json';
import errorSchema from '../../../contracts/error-body.json';

const schema = new Ajv({ schemaId: 'auto' }).compile(grantSchema);

it.each(grants)(
  'accepts a captured $provider create response in the shared schema and browser decoder',
  (grant) => {
    expect(schema(grant), JSON.stringify(schema.errors)).toBe(true);
    expect(validateCustomerGrant(grant)).toEqual(grant);
  },
);

it.each(grants)('rejects invalid $provider customer grants at both boundaries', (grant) => {
  const { ptt: _ptt, ...withoutPtt } = grant.client_config;
  expect(_ptt).toBeDefined();
  for (const bad of [
    { ...grant, session_id: 'ps_fixture' },
    { ...grant, client_token: 'short' },
    { ...grant, client_config: withoutPtt },
    { ...grant, credentials: { type: grant.provider } },
  ]) {
    expect(schema(bad)).toBe(false);
    expect(() => validateCustomerGrant(bad)).toThrow(
      expect.objectContaining({ code: 'invalid_grant' }),
    );
  }
});

it('matches the transcript and error contracts and exposes the corresponding hooks', () => {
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
  expect(turnSchema.required.every((key) => key in turn)).toBe(true);
  expect(clientTurn.text).toBe('Hello');
  expect(errorSchema.required.every((key) => key in error)).toBe(true);
  expect(new PersonaError(error.error, 'Microphone denied').code).toBe(error.error);
  expect(usePersonaSession).toBeTypeOf('function');
  expect(useTranscript).toBeTypeOf('function');
});
