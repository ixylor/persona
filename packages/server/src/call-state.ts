/**
 * What this process alone knows about its calls. Several servers would have to share it, so it is
 * kept in this one place; everything else about a call is in the session store.
 */
import { Mutex, SessionLocks } from './async';
import type { BrainRuns } from './brain-runs';
import type { ProviderName } from './persona';

/** The last answer Anam gave about a call the browser reported. */
export interface AnamLookup {
  providerId: string;
  expiresAt: Date;
  /** Attempt key of the call when it is ours. */
  key: string | null;
  failed: boolean;
}

export class CallState {
  /** One lock per session. Take it before {@link budget}, never after. */
  readonly locks = new SessionLocks();
  /** Counting calls and reserving a place is one step. */
  readonly budget = new Mutex();
  /** Ended sessions whose end could not be stored, so the application was not told yet. */
  readonly unreportedEnds = new Set<string>();
  /** True while the store does not answer the watchdog. */
  hasStoreFailed = false;
  /** When the store answered again after it had failed. */
  storeBackAt: Date | null = null;
  /** Sessions whose browser is older than 0.4.5: it neither reports silence nor says lines. */
  readonly oldBrowsers = new Set<string>();
  /** Reported Anam calls that are still being verified: session id and provider id. */
  readonly claims = new Map<string, { sessionId: string; done: Promise<void> }>();
  readonly anamLookups = new Map<string, AnamLookup>();
  /** Start of the newest provider listing that was complete and worked off without a failure. */
  readonly listedAt = new Map<ProviderName, Date>();
  /** Providers whose filtered listing has shown a call of this server. */
  readonly provenListings = new Set<ProviderName>();
  lastDiscovery: Date | null = null;
  /** Webhooks that were handled, being handled, and how far a half-handled one got. */
  readonly webhooks = {
    seen: new Set<string>(),
    open: new Set<string>(),
    progress: new Map<string, number>(),
  };

  constructor(
    /** The replies being written, and the push-to-talk turns they belong to. */
    readonly runs: BrainRuns,
  ) {}
}
