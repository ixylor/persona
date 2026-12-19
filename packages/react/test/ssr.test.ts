// @vitest-environment node
import { expect, it } from 'vitest';
import { PersonaProvider, PersonaRoom } from '../src';

it('imports safely without browser globals during server rendering', () => {
  expect(typeof window).toBe('undefined');
  expect(PersonaProvider).toBeTypeOf('function');
  expect(PersonaRoom).toBeTypeOf('function');
});
