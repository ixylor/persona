/** Session markers in provider prompts, and cleaning of the text providers send. */

const SID = 'ps_[a-f0-9]{26}';
const KEY = '[a-f0-9]{12}';
const PLACEHOLDER = 'You are a voice avatar. Replies are generated externally.';

const SESSION_ID = new RegExp(`^${SID}$`);
const ATTEMPT_KEY = new RegExp(`^${KEY}$`);

/** A session id and, when the marker names one, the key of a provider attempt. */
export type MarkerParts = readonly [sessionId: string, attemptKey: string | null];

/** True for the id of an SDK session. */
export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value);
}

/** Create a provider context marker, optionally naming one provider attempt. */
export function makeMarker(sessionId: string, attemptKey: string | null = null): string {
  if (!SESSION_ID.test(sessionId)) throw new Error('invalid session id');
  if (attemptKey === null) return `[[psdk:${sessionId}]]`;
  if (!ATTEMPT_KEY.test(attemptKey)) throw new Error('invalid attempt key');
  return `[[psdk:${sessionId}.${attemptKey}]]`;
}

/** Every SDK marker in a text, in order. */
export function findAllMarkers(content: string): MarkerParts[] {
  const marker = new RegExp(`\\[\\[psdk:(${SID})(?:\\.(${KEY}))?\\]\\]`, 'g');
  return [...content.matchAll(marker)].map((match) => [match[1] ?? '', match[2] ?? null]);
}

/** The first SDK marker in a text. */
export function findMarker(content: string): MarkerParts | null {
  return findAllMarkers(content)[0] ?? null;
}

/** The minimal provider prompt: the replies come from this server. */
export function placeholder(sessionId: string, attemptKey: string | null = null): string {
  return `${PLACEHOLDER} ${makeMarker(sessionId, attemptKey)}`;
}

/** Remove the marker and the placeholder from a text. */
export function stripMarker(content: string): string {
  return content
    .replace(new RegExp(`\\[\\[psdk:${SID}(?:\\.${KEY})?\\]\\]`, 'g'), '')
    .replaceAll(PLACEHOLDER, '')
    .trim();
}

/** One block Tavus put into a user turn: what the camera or the voice showed. */
export interface PerceptionItem {
  readonly kind: string;
  readonly content: string;
}

const BLOCK_NAME = '(user_[\\p{L}\\p{N}_-]+|camera_timeline)';
const BLOCK_OPEN = new RegExp(`<${BLOCK_NAME}>`, 'gu');
const BLOCK_CLOSE = new RegExp(`</${BLOCK_NAME}>`, 'gu');

/** Split a text into the words outside perception blocks and the blocks, in linear time. */
function splitPerception(content: string): { spoken: string; blocks: PerceptionItem[] } {
  const closings = new Map<string, number[]>();
  for (const closing of content.matchAll(BLOCK_CLOSE)) {
    const name = closing[1] ?? '';
    const starts = closings.get(name);
    if (starts) starts.push(closing.index);
    else closings.set(name, [closing.index]);
  }
  // Openings come in order, so the next closing of each name is found by moving forward only.
  const cursor = new Map<string, number>();
  let spoken = '';
  const blocks: PerceptionItem[] = [];
  let position = 0;
  for (const opening of content.matchAll(BLOCK_OPEN)) {
    if (opening.index < position) continue; // inside the block before
    const kind = opening[1] ?? '';
    const start = opening.index + opening[0].length;
    const ends = closings.get(kind) ?? [];
    let next = cursor.get(kind) ?? 0;
    while (next < ends.length && (ends[next] ?? 0) < start) next += 1;
    cursor.set(kind, next);
    const end = ends[next];
    if (end === undefined) continue; // never closed
    spoken += content.slice(position, opening.index);
    blocks.push({ kind, content: content.slice(start, end) });
    position = end + kind.length + 3;
  }
  return { spoken: spoken + content.slice(position), blocks };
}

/** The Tavus perception blocks of a user turn, in order. */
export function perceptionBlocks(content: string): PerceptionItem[] {
  return splitPerception(content).blocks;
}

/** Remove Tavus perception blocks from a user turn. */
export function stripPerception(content: string): string {
  return splitPerception(content).spoken.trim();
}

/** Remove perception blocks, and everything from a block that was never closed. */
export function cutPerception(content: string): string {
  const spoken = stripPerception(content);
  const opening = spoken.search(new RegExp(`<${BLOCK_NAME}>`, 'u'));
  return opening < 0 ? spoken : spoken.slice(0, opening).trim();
}

const NOISE = '\\*{1,2}\\s*inaudible\\s*\\*{1,2}|[[(]\\s*inaudible\\s*[\\])]';

/** Collapse every run of whitespace to one space and trim. */
export function collapse(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(' ');
}

/**
 * Remove the marks a provider's speech recognition leaves for sound that was not speech.
 *
 * Anam writes `**Inaudible**` into the text, mostly at the start of a push-to-talk turn.
 */
export function stripNoise(text: string): string {
  if (!new RegExp(NOISE, 'i').test(text)) return text;
  return collapse(text.replace(new RegExp(NOISE, 'gi'), ' '));
}

/** True for the message Anam sends in the user's place when nobody speaks for a while. */
export function isSilenceNotice(text: string): boolean {
  return /^\*\*User has been silent for \d+ seconds?\.?\*\*$/.test(text.trim());
}

/**
 * Whitespace of the canonical push-to-talk text, listed explicitly so every implementation
 * splits on exactly the same characters.
 */
const TURN_SPACE =
  // eslint-disable-next-line no-control-regex
  /[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/;

/**
 * Canonical push-to-talk text: NFC, whitespace runs collapsed to one space, trimmed.
 * The browser computes the same form (`contracts/ptt-canonical.json` holds shared fixtures).
 */
export function canonicalTurnText(text: string): string {
  return text.normalize('NFC').split(TURN_SPACE).filter(Boolean).join(' ');
}
