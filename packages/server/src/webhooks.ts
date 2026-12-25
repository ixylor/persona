/** Tavus webhook authentication. */
import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verify a hex HMAC-SHA256 of the raw request bytes. Anything that is not 64 hex digits is
 * rejected before comparing, so a bad header never throws.
 */
export function verifySignature(
  body: Uint8Array,
  signature: string | null,
  secret: string,
): boolean {
  if (signature === null || !secret || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
