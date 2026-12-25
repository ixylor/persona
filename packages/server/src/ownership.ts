/**
 * Decide whether a provider call belongs to this SDK.
 *
 * Provider accounts are often shared with other apps, so cleanup must never stop a call it cannot
 * prove it created. A call is ours only when two independent marks agree.
 */
import { findMarker, isSessionId, makeMarker, type MarkerParts } from './marker';
import { isRecord } from './validate';

/** Anam `clientLabel` on every session token this SDK makes. */
export const CLIENT_LABEL = 'ixylor-persona';

/**
 * Label for a persona hosted at Anam. Its prompt belongs to the customer, so the marker goes into
 * the label, which Anam repeats in its session record.
 */
export function hostedAnamLabel(sessionId: string, attemptKey: string | null): string {
  return `${CLIENT_LABEL} ${makeMarker(sessionId, attemptKey)}`;
}

function hostedAnamMark(label: unknown): MarkerParts | null {
  if (typeof label !== 'string') return null;
  const mark = findMarker(label);
  // A label without an attempt key proves nothing about this SDK.
  if (mark === null || mark[1] === null || label !== hostedAnamLabel(...mark)) return null;
  return mark;
}

/** Session id and attempt key of an Anam session that is ours, else `null`. */
export function ownedAnamMark(entry: Record<string, unknown>): MarkerParts | null {
  if (entry.clientLabel !== CLIENT_LABEL) return hostedAnamMark(entry.clientLabel);
  const config = entry.personaConfig;
  const prompt = isRecord(config) ? config.systemPrompt : null;
  return typeof prompt === 'string' ? findMarker(prompt) : null;
}

/**
 * Session id and attempt key of a Tavus conversation that is ours, else `null`. Its name is the
 * session id, and its context carries the marker for that same id.
 */
export function ownedTavusMark(entry: Record<string, unknown>): MarkerParts | null {
  const { conversation_name: name, conversational_context: context } = entry;
  if (typeof name !== 'string' || typeof context !== 'string') return null;
  // Tavus stores "ps_<hex>" as "ps <hex>".
  const sessionId = name.replaceAll(' ', '_');
  const mark = findMarker(context);
  return isSessionId(sessionId) && mark?.[0] === sessionId ? mark : null;
}

const ISO_TIME =
  /^\d{4}-?\d{2}-?\d{2}[T ]\d{2}(:?\d{2}(:?\d{2}([.,]\d+)?)?)?(Z|[+-]\d{2}(:?\d{2})?)$/i;

/** Parse a provider's ISO-8601 time; `null` when absent, malformed or without a time zone. */
export function parseTime(value: unknown): Date | null {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const time = new Date(value.replace(' ', 'T').replace(/([.,]\d{3})\d+/, '$1'));
  return Number.isNaN(time.getTime()) ? null : time;
}
