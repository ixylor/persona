/** What a provider adapter does. */
import type { Credentials, Session, TranscriptTurn } from '../models';
import type { Persona, ProviderName } from '../persona';

/** How a failed start is handled: try the next provider, or report a wrong setting. */
export type ErrorKind = 'failover' | 'config' | 'fatal';

/** An open provider call that carries this SDK's marks. */
export interface OwnedCall {
  providerSessionId: string;
  sessionId: string;
  /** `null` when its marker names no attempt. */
  attemptKey: string | null;
  /** `null` when the provider does not say. */
  createdAt: Date | null;
}

/**
 * A provider start failed after the provider may already have created a paid call. The id is set
 * when the provider returned one before the rest of its answer proved unusable.
 */
export class AmbiguousStartError extends Error {
  override readonly name = 'AmbiguousStartError';
  readonly code = 'ambiguous_start';
  constructor(
    message: string,
    readonly providerSessionId: string | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * The provider neither confirmed nor ruled out that the call ended. The server keeps counting it
 * and tries again.
 */
export class StopUnconfirmedError extends Error {
  override readonly name = 'StopUnconfirmedError';
  readonly code = 'stop_unconfirmed';
}

/** A listing broke off. What was read until then can still be used. */
export class IncompleteListingError extends Error {
  override readonly name = 'IncompleteListingError';
  constructor(
    provider: string,
    readonly items: OwnedCall[],
  ) {
    super(`Incomplete ${provider} listing`);
  }
}

/**
 * What a start gives back. A provider that already knows the id of an Anam call may add it as
 * `conversation_id`; the browser never sees that one.
 */
export type StartResult = Credentials & { conversation_id?: string };

/** The server's side of a provider. */
export interface ProviderAdapter {
  readonly name: ProviderName;
  /** True when listings hold only the calls of one configured API key. */
  readonly filteredListing?: boolean;
  /** Create a call for the newest attempt of the session. */
  start(
    session: Session,
    persona: Persona,
    options?: { signal?: AbortSignal },
  ): Promise<StartResult>;
  /** Resolve only once the provider confirmed that the call is over. */
  stop(providerSessionId: string): Promise<void>;
  /** True only if the provider confirms that this call carries our marks for `sessionId`. */
  verifyOwner(providerSessionId: string, sessionId: string): Promise<boolean>;
  /**
   * Attempt key of a call proven ours for `sessionId`; `null` when it is not ours or names no
   * attempt. Throws when the provider cannot answer, so the server can ask again.
   */
  ownedAttempt(providerSessionId: string, sessionId: string): Promise<string | null>;
  fetchTranscript(providerSessionId: string): Promise<TranscriptTurn[] | null>;
  /** Open calls that carry our marks. */
  listActive(): Promise<OwnedCall[]>;
  classifyError(error: unknown): ErrorKind;
}
