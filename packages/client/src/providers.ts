/**
 * The one list of avatar providers the browser client knows. Every other module (grant
 * validation, adapter registry, manual switch targets, React) derives from it, so adding a
 * provider is a change here plus its adapter, never a new binary `anam ? … : …` branch.
 * Wire values are unchanged ("anam", "tavus").
 */
export const PROVIDER_NAMES = ['anam', 'tavus'] as const;
/** A provider wire name. */
export type ProviderName = (typeof PROVIDER_NAMES)[number];
/**
 * String fields each provider's grant credentials must carry (besides `type`, which equals
 * the provider name). Internal: used by grant validation.
 */
export const CREDENTIAL_FIELDS: Readonly<Record<ProviderName, readonly string[]>> = {
  anam: ['session_token'],
  tavus: ['conversation_id', 'room_url', 'meeting_token'],
};
/** True when `value` is one of {@link PROVIDER_NAMES}. */
export function isProviderName(value: unknown): value is ProviderName {
  return typeof value === 'string' && (PROVIDER_NAMES as readonly string[]).includes(value);
}
