import { AnamAdapter } from './adapters/anam';
import { TavusAdapter } from './adapters/tavus';
import type { AdapterFactory, ClientAdapter } from './adapters/types';
import type { Logger } from './logger';

/** Built-in providers, with their required credential fields and default adapters. */
export const PROVIDER_REGISTRY = {
  anam: {
    credentialFields: ['session_token'],
    createAdapter: (logger: Logger) => new AnamAdapter(undefined, logger),
  },
  tavus: {
    credentialFields: ['conversation_id', 'room_url', 'meeting_token'],
    createAdapter: (logger: Logger) => new TavusAdapter(undefined, logger),
  },
} satisfies Record<
  string,
  { credentialFields: readonly string[]; createAdapter: (logger: Logger) => ClientAdapter }
>;

/** A provider wire name. */
export type ProviderName = keyof typeof PROVIDER_REGISTRY;
/** The wire names in registry order. */
export const PROVIDER_NAMES: readonly ProviderName[] = Object.keys(
  PROVIDER_REGISTRY,
) as ProviderName[];

/** Bind the client logger while deferring adapter creation until a provider is selected. */
export function defaultAdapterFactories(
  logger: Logger,
): Partial<Record<ProviderName, AdapterFactory>> {
  return Object.fromEntries(
    PROVIDER_NAMES.map((name) => [name, () => PROVIDER_REGISTRY[name].createAdapter(logger)]),
  );
}
/** True when `value` is one of {@link PROVIDER_NAMES}. */
export function isProviderName(value: unknown): value is ProviderName {
  return typeof value === 'string' && (PROVIDER_NAMES as readonly string[]).includes(value);
}
