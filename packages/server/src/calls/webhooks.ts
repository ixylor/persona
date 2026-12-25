/** Tavus webhooks: a call that shut down, and its transcript. */
import { createHash } from 'node:crypto';
import { TimeoutError, withTimeout } from '../async';
import { HttpError } from '../errors';
import { logEvent } from '../logging';
import { transcriptTurns } from '../providers/tavus';
import { dropOldest } from '../store';
import { isRecord } from '../validate';
import { verifySignature } from '../webhooks';
import type { CallCore } from './core';
import { closeLiveInterval } from './endings';
import { refreshCleanup } from './stops';

/** Tavus sends a webhook again when it gets no answer in a few seconds. */
const HANDLE_MS = 2000;
const MAX_REMEMBERED = 10_000;

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

export class TavusWebhooks {
  constructor(
    private readonly core: CallCore,
    private readonly secret: string,
  ) {}

  /** Webhooks are received only with a secret to verify them. */
  get isEnabled(): boolean {
    return this.secret.trim() !== '';
  }

  /** Verify a delivery and handle it once. Throws {@link HttpError} when Tavus should retry. */
  async receive(raw: Uint8Array, signature: string | null): Promise<void> {
    if (!verifySignature(raw, signature, this.secret)) this.reject(401, 'invalid_signature');
    let event: unknown;
    try {
      event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    } catch {
      this.reject(400, 'invalid_json');
    }
    if (!isRecord(event)) this.reject(400, 'invalid_json');
    const { conversation_id, event_type, timestamp } = event;
    const key =
      [conversation_id, event_type, timestamp].map(text).join('|') + (timestamp ? '' : sha256(raw));
    const { seen, open, progress } = this.core.state.webhooks;
    if (seen.has(key)) return;
    if (open.has(key)) throw new HttpError(503, { error: 'webhook_pending' });
    open.add(key);
    // Remembered only once it is done, so a delivery that failed can be made again. One that is
    // slow goes on after the answer.
    const handled = this.handle(event, key)
      .then(() => {
        seen.add(key);
        dropOldest(seen, MAX_REMEMBERED);
        progress.delete(key);
      })
      .finally(() => open.delete(key));
    this.core.background(handled);
    try {
      await withTimeout(handled, HANDLE_MS);
    } catch (error) {
      if (error instanceof TimeoutError) throw new HttpError(503, { error: 'webhook_pending' });
      throw error;
    }
  }

  private reject(status: number, error: string): never {
    logEvent(this.core.logger, 'warn', 'webhook.rejected', { provider: 'tavus' });
    throw new HttpError(status, { error });
  }

  private async handle(event: Record<string, unknown>, key: string): Promise<void> {
    const kind = event.event_type;
    if (kind !== 'system.shutdown' && kind !== 'application.transcription_ready') return;
    const conversationId = text(event.conversation_id);
    if (!conversationId) throw new HttpError(400, { error: 'invalid_webhook' });
    const found = await this.core.store.findByProviderSession(conversationId);
    if (!found) throw new HttpError(503, { error: 'webhook_pending' });
    const properties = isRecord(event.properties) ? event.properties : {};
    await this.core.hold(found.id, () =>
      kind === 'system.shutdown'
        ? this.shutDown(found.id, conversationId, properties)
        : this.addTranscript(found.id, conversationId, properties, key),
    );
  }

  private async shutDown(
    sessionId: string,
    conversationId: string,
    properties: Record<string, unknown>,
  ): Promise<void> {
    const session = await this.core.store.get(sessionId);
    const attempt = session?.attempts.find(
      ({ provider, providerSessionId }) =>
        provider === 'tavus' && providerSessionId === conversationId,
    );
    if (!session || !attempt) throw new HttpError(503, { error: 'webhook_pending' });
    const now = this.core.clock();
    if (attempt === session.attempts.at(-1)) closeLiveInterval(session, now);
    attempt.endedAt ??= now;
    attempt.stopState = 'confirmed';
    attempt.endReason ??= text(properties.shutdown_reason) || 'shutdown';
    refreshCleanup(session);
    await this.core.store.update(session);
  }

  /** Add the turns of a transcript, going on where an earlier delivery broke off. */
  private async addTranscript(
    sessionId: string,
    conversationId: string,
    properties: Record<string, unknown>,
    key: string,
  ): Promise<void> {
    const { store, state } = this.core;
    const session = await store.get(sessionId);
    if (
      !session?.attempts.some(
        ({ provider, providerSessionId }) =>
          provider === 'tavus' && providerSessionId === conversationId,
      )
    )
      throw new HttpError(503, { error: 'webhook_pending' });
    const { progress } = state.webhooks;
    const known = new Set(session.history.map((turn) => turn.deliveryId));
    const delivery = sha256(key);
    for (const [index, turn] of transcriptTurns(properties.transcript).entries()) {
      const deliveryId = `${delivery}:${index}`;
      if (index < (progress.get(key) ?? 0) || known.has(deliveryId)) continue;
      await store.appendTurn(sessionId, { ...turn, deliveryId });
      progress.delete(key);
      progress.set(key, index + 1);
      dropOldest(progress, MAX_REMEMBERED);
    }
  }
}
