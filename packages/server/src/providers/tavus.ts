/** Tavus PAL and conversation REST adapter. */
import { createHash } from 'node:crypto';
import { abortable, CancelledError, errorClass, TimeoutError, withTimeout } from '../async';
import type { Env } from '../config';
import {
  ConfigError,
  DeadlineReachedError,
  definiteRejection,
  PersonaConfigError,
  SessionStartError,
  unauthorizedError,
} from '../errors';
import {
  HttpClient,
  HttpNetworkError,
  HttpStatusError,
  InvalidResponseError,
  isUnavailable,
  resourceUrl,
  type Fetch,
  type ProviderResponse,
} from '../http';
import { consoleLogger, logEvent, type Logger } from '../logging';
import { makeMarker, placeholder } from '../marker';
import {
  addSeconds,
  attemptKey,
  secondsBetween,
  systemClock,
  transcriptTurn,
  type Clock,
  type Credentials,
  type Session,
  type TranscriptTurn,
} from '../models';
import { ownedTavusMark, parseTime } from '../ownership';
import {
  brainModeOf,
  hasRuntimeSettings,
  languageCode,
  withLanguage,
  type Persona,
  type TavusConfig,
} from '../persona';
import { dropOldest, InMemoryStore, PalCacheError, type TavusPalStore } from '../store';
import { httpsMountUrl, mountUrl } from '../url';
import { isRecord } from '../validate';
import {
  AmbiguousStartError,
  IncompleteListingError,
  type ErrorKind,
  type OwnedCall,
  type ProviderAdapter,
} from './base';

const API = 'https://tavusapi.com/v2';
export const PALS_URL = `${API}/pals`;
const CONVERSATIONS_URL = `${API}/conversations`;
/** Do not start a call with less time than this left. */
export const MIN_PROVIDER_SECONDS = 15;
const RUNTIME_PREFIX = 'ixylor-persona-runtime-';
const MAX_LIST_PAGES = 50;
const MAX_RUNTIME_TASKS = 32;
const RUNTIME_TIMEOUT_MS = 120_000;
/** How long a PAL that was just checked is used without another look. */
const PROVEN_SECONDS = 600;
const MAX_PROVEN = 128;
/** Tavus accepts callback secrets of 1 to 256 UTF-8 bytes. */
export const CALLBACK_SECRET_MAX_BYTES = 256;

/** A PAL lookup was given up before any conversation was asked for: nothing can be running. */
export class PalStartCancelledError extends CancelledError {
  override readonly name = 'PalStartCancelledError';
}

/** The request for a PAL. */
export interface PalBody extends Record<string, unknown> {
  pal_name: string;
  layers: Record<string, Record<string, unknown>>;
}

/** Address of the LLM a PAL calls. */
export function palBrainUrl(data: unknown): unknown {
  const layers = isRecord(data) ? data.layers : null;
  const llm = isRecord(layers) ? layers.llm : null;
  return isRecord(llm) ? llm.base_url : null;
}

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** True for a PAL that calls an SDK server, and so was made by one. */
function isSdkPal(data: unknown): boolean {
  const layers = isRecord(data) ? data.layers : null;
  const llm = isRecord(layers) ? layers.llm : null;
  return (
    isRecord(llm) &&
    llm.model === 'ixylor-persona-brain' &&
    typeof llm.base_url === 'string' &&
    llm.base_url.endsWith('/brain/v1')
  );
}

function palCreateError(status: number): SessionStartError | null {
  // An address that creates things and answers 404 rejected the request itself.
  const error = definiteRejection('tavus', status === 404 ? 400 : status, 'pal', 'providers.tavus');
  if (error?.code !== 'tavus_pal_invalid') return error;
  return new SessionStartError(error.code, 'Tavus rejected the runtime PAL settings.', {
    provider: 'tavus',
    field: 'providers.tavus',
  });
}

async function palCache<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof PalCacheError)) throw error;
    throw new SessionStartError(
      'tavus_pal_cache_unavailable',
      'The Tavus PAL cache is temporarily unavailable.',
      { provider: 'tavus', httpStatus: 503 },
    );
  }
}

/** The changes that turn an existing PAL into this one. */
export function palPatch(body: PalBody): Record<string, unknown>[] {
  return Object.entries(body).map(([key, value]) => ({ op: 'replace', path: `/${key}`, value }));
}

/**
 * JSON with sorted keys, byte for byte as the Python server writes it: both find the same PAL for
 * the same settings.
 */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(', ')}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${sortedJson(key)}: ${sortedJson(value[key])}`);
    return `{${entries.join(', ')}}`;
  }
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export interface TavusOptions {
  apiKey: string;
  brainSecret?: string;
  callbackSecret?: string;
  publicBaseUrl?: string;
  prefix?: string;
  fetch?: Fetch;
  /** Make conversations that cannot connect. */
  devMode?: boolean;
  env?: Env;
  /** PAL for personas without their own. */
  defaultPalId?: string | null;
  palStore?: TavusPalStore;
  clock?: Clock;
  logger?: Logger;
}

/** Makes Tavus PALs and conversations, and ends them. */
export class TavusAdapter implements ProviderAdapter {
  readonly name = 'tavus';
  /** @internal */
  readonly defaultPalId: string | null;
  private readonly headers: Record<string, string>;
  private readonly brainSecret: string;
  private readonly callbackSecret: string;
  private readonly publicBaseUrl: string;
  private readonly prefix: string;
  private readonly apiKey: string;
  private readonly http: HttpClient;
  private readonly devMode: boolean;
  private readonly env: Env;
  private readonly palStore: TavusPalStore;
  private readonly clock: Clock;
  private readonly logger: Logger;
  /** Lookups under way, by settings: calls with the same settings share one. */
  private readonly palTasks = new Map<string, Promise<string>>();
  private readonly provenPals = new Map<string, { palId: string; until: Date }>();
  private readonly closing = new AbortController();

  constructor(options: TavusOptions) {
    this.apiKey = options.apiKey;
    this.headers = { 'x-api-key': options.apiKey };
    this.brainSecret = options.brainSecret ?? '';
    this.callbackSecret = options.callbackSecret ?? '';
    this.publicBaseUrl = options.publicBaseUrl ?? '';
    this.prefix = options.prefix ?? '/persona';
    this.http = new HttpClient(options.fetch);
    this.devMode = options.devMode ?? false;
    this.env = options.env ?? process.env;
    this.defaultPalId = options.defaultPalId ?? null;
    this.palStore = options.palStore ?? new InMemoryStore();
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? consoleLogger();
  }

  /** Give up open PAL lookups. */
  close(): void {
    this.closing.abort();
  }

  private get mount(): string {
    return mountUrl(this.publicBaseUrl, this.prefix);
  }

  /** @internal */
  getPal(palId: string): Promise<ProviderResponse> {
    return this.http.get(resourceUrl(PALS_URL, palId), { headers: this.headers });
  }

  /** @internal */
  getFace(faceId: string): Promise<ProviderResponse> {
    return this.http.get(resourceUrl(`${API}/replicas`, faceId), { headers: this.headers });
  }

  /** @internal Ask Tavus to check a combination without making a call. */
  testConversation(
    faceId: string,
    palId: string,
    language: string | null = null,
  ): Promise<ProviderResponse> {
    return this.http.post(CONVERSATIONS_URL, {
      headers: this.headers,
      body: {
        face_id: faceId,
        pal_id: palId,
        test_mode: true,
        ...(language ? { properties: { languages: [language] } } : {}),
      },
    });
  }

  /** The request for a PAL that answers through this server. */
  palBody(config: TavusConfig, name: string): PalBody {
    return {
      pal_name: name,
      pipeline_mode: 'full',
      system_prompt: 'You are a voice avatar. Replies are generated externally.',
      default_face_id: config.faceId,
      layers: {
        llm: {
          model: 'ixylor-persona-brain',
          base_url: `${this.mount}/brain/v1`,
          api_key: this.brainSecret,
          speculative_inference: false,
        },
        perception: { perception_model: config.perception },
        conversational_flow: { turn_taking_patience: config.turnTakingPatience },
        ...(config.tts ? { tts: this.voice(config.tts) } : {}),
      },
    };
  }

  private voice(tts: NonNullable<TavusConfig['tts']>): Record<string, unknown> {
    const key = tts.apiKeyEnv ? (this.env[tts.apiKeyEnv] ?? '') : null;
    if (key !== null && !key.trim())
      throw new ConfigError(`${tts.apiKeyEnv ?? ''} is not set (providers.tavus.tts)`);
    return {
      tts_engine: tts.engine,
      external_voice_id: tts.externalVoiceId,
      ...(tts.model ? { tts_model_name: tts.model } : {}),
      ...(key === null ? {} : { api_key: key }),
    };
  }

  /** Register a PAL and return its id. */
  async createPal(body: PalBody): Promise<string> {
    const response = await this.http.post(PALS_URL, {
      headers: this.headers,
      body,
      signal: this.closing.signal,
    });
    const data = response.check().json();
    const palId = isRecord(data) ? data.pal_id : null;
    if (!isValidId(palId)) throw new InvalidResponseError('Tavus create PAL returned no pal_id');
    return palId;
  }

  /** Change a PAL in place; false when it does not exist. Refuses one this SDK did not make. */
  async updatePal(palId: string, body: PalBody): Promise<boolean> {
    const existing = await this.getPal(palId);
    if (existing.status === 404) return false;
    existing.check();
    let data: unknown = null;
    try {
      data = existing.json();
    } catch {
      // Not proven ours.
    }
    if (!isSdkPal(data))
      throw new ConfigError(
        `Cannot replace Tavus PAL '${palId}': SDK ownership could not be verified`,
      );
    const response = await this.http.request('PATCH', resourceUrl(PALS_URL, palId), {
      headers: this.headers,
      body: palPatch(body),
    });
    if (response.status === 404) return false;
    response.check();
    return true;
  }

  /** The request for a conversation. */
  conversationBody(session: Session, persona: Persona, palId: string): Record<string, unknown> {
    const { tavus } = persona.providers;
    if (!tavus) throw new Error('providers.tavus missing');
    const key = attemptKey(session);
    const language = languageCode(persona);
    return {
      pal_id: palId,
      face_id: tavus.faceId,
      conversation_name: session.id,
      // Tavus adds this to the PAL's prompt. A hosted PAL writes the replies itself, so it gets
      // the ownership marker and the language, never the placeholder.
      conversational_context:
        brainModeOf(persona, 'tavus') === 'provider'
          ? withLanguage(persona, makeMarker(session.id, key))
          : placeholder(session.id, key),
      require_auth: true,
      // Private room: one person and the avatar. Nobody else can join with the link.
      max_participants: 2,
      properties: {
        max_call_duration: persona.maxSessionSeconds,
        participant_left_timeout: 0,
        participant_absent_timeout: 60,
        ...(language ? { languages: [language] } : {}),
      },
      ...(this.publicBaseUrl && this.callbackSecret
        ? { callback_url: `${this.mount}/webhooks/tavus`, callback_secret: this.callbackSecret }
        : {}),
      ...(persona.greeting ? { custom_greeting: persona.greeting } : {}),
      ...(this.devMode ? { test_mode: true } : {}),
    };
  }

  async start(
    session: Session,
    persona: Persona,
    options: { signal?: AbortSignal } = {},
  ): Promise<Credentials> {
    if (this.needsRuntimePal(persona) && this.defaultPalId)
      return (await this.startRuntime(session, persona, options)).credentials;
    const palId = persona.providers.tavus?.palId ?? this.defaultPalId;
    if (!palId) throw new ConfigError('providers.tavus.pal_id missing; run ixylor-persona setup');
    return this.startConversation(session, persona, palId, options.signal);
  }

  /**
   * @internal Find or make the PAL for these settings, then start a conversation with the time
   * that is left. Both together have the persona's start timeout.
   */
  async startRuntime(
    session: Session,
    persona: Persona,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ credentials: Credentials; seconds: number }> {
    const { tavus } = persona.providers;
    if (!tavus) throw new Error('providers.tavus missing');
    const { signal } = options;
    const timeout = new AbortController();
    const progress = { isConversationAsked: false };
    const work = async (): Promise<{ credentials: Credentials; seconds: number }> => {
      const palId = await this.runtimePal(tavus);
      if (timeout.signal.aborted || signal?.aborted) throw new CancelledError();
      const left =
        session.deadlineAt === null
          ? Infinity
          : Math.trunc(secondsBetween(this.clock(), session.deadlineAt));
      const seconds = Math.min(persona.maxSessionSeconds, left);
      if (seconds < MIN_PROVIDER_SECONDS) throw new DeadlineReachedError();
      progress.isConversationAsked = true;
      const credentials = await this.startConversation(
        session,
        { ...persona, maxSessionSeconds: seconds },
        palId,
        signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
      );
      return { credentials, seconds };
    };
    try {
      return await withTimeout(abortable(work(), signal), persona.failover.startTimeoutMs);
    } catch (error) {
      if (error instanceof TimeoutError) {
        timeout.abort();
        if (progress.isConversationAsked)
          throw new AmbiguousStartError('Tavus create exceeded the start timeout', null, {
            cause: error,
          });
      }
      if (error instanceof CancelledError && !progress.isConversationAsked)
        throw new PalStartCancelledError();
      throw error;
    }
  }

  /** @internal True when the persona needs a PAL made for its own settings. */
  needsRuntimePal(persona: Persona): boolean {
    const { tavus } = persona.providers;
    return tavus !== null && !tavus.palId && hasRuntimeSettings(tavus);
  }

  /** @internal The PAL request for these settings; throws when something it needs is missing. */
  runtimeBody(config: TavusConfig): { digest: string; name: string; body: PalBody } {
    try {
      httpsMountUrl(this.publicBaseUrl, this.prefix);
    } catch {
      throw new PersonaConfigError(
        'public_base_url',
        'Runtime PALs require a public HTTPS URL.',
        'tavus',
      );
    }
    if (
      !this.brainSecret.trim() ||
      !this.callbackSecret.trim() ||
      Buffer.byteLength(this.callbackSecret) > CALLBACK_SECRET_MAX_BYTES
    )
      throw new PersonaConfigError(
        'providers.tavus',
        'Runtime PALs require a brain secret and a 1..256-byte callback secret.',
        'tavus',
      );
    let body: PalBody;
    try {
      body = this.palBody(config, '');
    } catch {
      throw new PersonaConfigError(
        'providers.tavus.tts.api_key_env',
        'The configured Tavus voice key is missing.',
        'tavus',
      );
    }
    // Face and greeting belong to the conversation. Tavus wants a face to make a PAL, but it does
    // not change what the PAL does, so it is not part of the digest.
    const digest = createHash('sha256')
      .update(sortedJson([this.defaultPalId, this.apiKey, body.layers]))
      .digest('hex');
    const name = `${RUNTIME_PREFIX}${digest.slice(0, 20)}`;
    return { digest, name, body: { ...body, pal_name: name } };
  }

  /** @internal The id of a PAL with these settings, made once and then reused. */
  async runtimePal(
    config: TavusConfig,
    verify?: (palId: string) => Promise<void>,
  ): Promise<string> {
    const { digest, name, body } = this.runtimeBody(config);
    let task = this.palTasks.get(digest);
    if (!task) {
      if (this.closing.signal.aborted || this.palTasks.size >= MAX_RUNTIME_TASKS)
        throw new TimeoutError('Tavus runtime PAL resolution is unavailable');
      // Shared by every call with these settings, so it never depends on one caller's checks:
      // each caller verifies the result itself.
      task = withTimeout(
        abortable(this.resolveRuntimePal(digest, name, body), this.closing.signal),
        RUNTIME_TIMEOUT_MS,
      )
        .catch((error: unknown) => {
          logEvent(this.logger, 'warn', 'pal.resolution_failed', {
            provider: 'tavus',
            error_class: errorClass(error),
          });
          throw error;
        })
        .finally(() => this.palTasks.delete(digest));
      this.palTasks.set(digest, task);
    }
    const palId = await task;
    await verify?.(palId);
    return palId;
  }

  private async resolveRuntimePal(digest: string, name: string, body: PalBody): Promise<string> {
    const proven = this.provenPals.get(digest);
    const isProven = proven !== undefined && proven.until > this.clock();
    const palId = isProven ? proven.palId : await this.findOrCreatePal(digest, name, body);
    await palCache(this.palStore.saveTavusPal(digest, palId));
    this.provenPals.delete(digest);
    this.provenPals.set(
      digest,
      isProven ? proven : { palId, until: addSeconds(this.clock(), PROVEN_SECONDS) },
    );
    dropOldest(this.provenPals, MAX_PROVEN);
    return palId;
  }

  private async findOrCreatePal(digest: string, name: string, body: PalBody): Promise<string> {
    const cached = (await palCache(this.palStore.loadTavusPals()))[digest];
    if (cached && (await this.isOurRuntimePal(cached, name))) return cached;
    const found = await this.findRuntimePal(name);
    if (found) return found;
    try {
      return await this.createPal(body);
    } catch (error) {
      if (error instanceof HttpStatusError) throw palCreateError(error.status) ?? error;
      throw error;
    }
  }

  /** False when the PAL is gone; throws when it exists but is not this deployment's. */
  private async isOurRuntimePal(palId: string, name: string): Promise<boolean> {
    if (!isValidId(palId)) throw new InvalidResponseError('Invalid cached Tavus PAL ID');
    const response = await this.getPal(palId);
    if (response.status === 400 || response.status === 404) return false;
    if (response.status === 401 || response.status === 403) throw unauthorizedError('tavus');
    response.check();
    let data: unknown = null;
    try {
      data = response.json();
    } catch {
      // Not proven ours.
    }
    if (palBrainUrl(data) !== `${this.mount}/brain/v1`)
      throw new SessionStartError(
        'tavus_pal_foreign',
        "The Tavus PAL does not use this deployment's brain.",
        { provider: 'tavus', field: 'providers.tavus.pal_id' },
      );
    if (!isRecord(data) || data.pal_name !== name || !isSdkPal(data))
      throw new SessionStartError(
        'tavus_pal_unowned',
        'Cannot reuse Tavus PAL: SDK ownership could not be verified.',
        { provider: 'tavus', field: 'providers.tavus.pal_id' },
      );
    return true;
  }

  private async findRuntimePal(name: string): Promise<string | null> {
    let seen = 0;
    try {
      for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
        const response = await this.http.get(PALS_URL, {
          headers: this.headers,
          query: { limit: 100, page },
          signal: this.closing.signal,
        });
        const data = response.check().json();
        if (!isRecord(data) || !Array.isArray(data.data))
          throw new InvalidResponseError('Invalid Tavus PAL list');
        const entries: unknown[] = data.data;
        for (const entry of entries)
          if (
            isRecord(entry) &&
            entry.pal_name === name &&
            isValidId(entry.pal_id) &&
            (await this.isOurRuntimePal(entry.pal_id, name))
          )
            return entry.pal_id;
        seen += entries.length;
        const total = data.total_count;
        if (entries.length === 0 || typeof total !== 'number' || seen >= total) break;
      }
    } catch (error) {
      if (!isUnavailable(error)) throw error;
      logEvent(this.logger, 'warn', 'pal.list_failed', { provider: 'tavus' });
    }
    return null;
  }

  private async startConversation(
    session: Session,
    persona: Persona,
    palId: string,
    signal?: AbortSignal,
  ): Promise<Credentials> {
    const body = this.conversationBody(session, persona, palId);
    let response: ProviderResponse;
    try {
      response = await this.http.post(CONVERSATIONS_URL, {
        headers: this.headers,
        body,
        ...(signal ? { signal } : {}),
      });
      response.check();
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      if (error instanceof HttpNetworkError && !error.dispatched) throw error;
      if (
        error instanceof HttpStatusError &&
        [400, 401, 402, 403, 404, 422, 429].includes(error.status)
      )
        throw error; // Tavus refused, so nothing was made
      throw new AmbiguousStartError('Tavus create outcome unknown', null, { cause: error });
    }
    let data: unknown;
    try {
      data = response.json();
    } catch (error) {
      throw new AmbiguousStartError('Tavus create returned invalid JSON', null, { cause: error });
    }
    const conversationId = isRecord(data) ? data.conversation_id : null;
    if (!isRecord(data) || !isValidId(conversationId))
      throw new AmbiguousStartError('Tavus create returned no conversation_id');
    // The id is known from here on: any later failure reports it, so the call gets stopped.
    const { conversation_url: roomUrl, meeting_token: token } = data;
    if (typeof roomUrl !== 'string' || !roomUrl || typeof token !== 'string' || !token)
      throw new AmbiguousStartError('Tavus create returned incomplete credentials', conversationId);
    return {
      type: 'tavus',
      conversation_id: conversationId,
      room_url: roomUrl,
      meeting_token: token,
    };
  }

  async stop(providerSessionId: string): Promise<void> {
    const url = resourceUrl(CONVERSATIONS_URL, providerSessionId);
    const response = await this.http.post(`${url}/end`, { headers: this.headers });
    if (response.status === 404) return;
    if (response.status === 400) {
      // Also the answer for a conversation that has ended already.
      const current = await this.http.get(url, { headers: this.headers });
      if (current.status === 404) return;
      if (current.ok) {
        const data = current.json();
        if (isRecord(data) && data.status === 'ended') return;
      }
    }
    response.check();
  }

  private async readConversation(
    providerSessionId: string,
    query: Record<string, string> = {},
  ): Promise<Record<string, unknown> | null> {
    const response = await this.http.get(resourceUrl(CONVERSATIONS_URL, providerSessionId), {
      headers: this.headers,
      query,
    });
    if (response.status === 404) return null;
    const data = response.check().json();
    return isRecord(data) ? data : {};
  }

  async verifyOwner(providerSessionId: string, sessionId: string): Promise<boolean> {
    const data = await this.readConversation(providerSessionId);
    return data !== null && ownedTavusMark(data)?.[0] === sessionId;
  }

  async ownedAttempt(providerSessionId: string, sessionId: string): Promise<string | null> {
    const data = await this.readConversation(providerSessionId);
    const mark = data && ownedTavusMark(data);
    return mark?.[0] === sessionId ? mark[1] : null;
  }

  async fetchTranscript(providerSessionId: string): Promise<TranscriptTurn[] | null> {
    const data = await this.readConversation(providerSessionId, { verbose: 'true' });
    if (data === null) return null;
    const events: unknown[] = Array.isArray(data.events) ? data.events : [];
    return events
      .filter(isRecord)
      .filter((event) => event.event_type === 'application.transcription_ready')
      .flatMap((event) =>
        transcriptTurns(isRecord(event.properties) ? event.properties.transcript : []),
      );
  }

  classifyError(error: unknown): ErrorKind {
    if (
      error instanceof TimeoutError ||
      error instanceof HttpNetworkError ||
      error instanceof AmbiguousStartError
    )
      return 'failover';
    if (error instanceof HttpStatusError) {
      const { status } = error;
      if (
        status === 402 || // no credit left
        status === 429 ||
        status >= 500 ||
        (status === 400 && error.response.text.toLowerCase().includes('maximum concurrent'))
      )
        return 'failover';
      if ([400, 401, 403, 422].includes(status)) return 'config';
    }
    return 'fatal';
  }

  /** List open conversations this SDK made. Those of other apps are never returned. */
  async listActive(options: { maxPages?: number } = {}): Promise<OwnedCall[]> {
    const owned: OwnedCall[] = [];
    const maxPages = options.maxPages ?? MAX_LIST_PAGES;
    let seen = 0;
    for (let page = 1; page <= maxPages; page += 1) {
      const response = await this.http.get(CONVERSATIONS_URL, {
        headers: this.headers,
        query: { status: 'active', limit: 100, page },
      });
      const data = response.check().json();
      const entries: unknown = isRecord(data) ? (data.data ?? data.conversations) : null;
      if (!isRecord(data) || !Array.isArray(entries)) break;
      seen += entries.length;
      for (const entry of entries.filter(isRecord)) {
        const mark = ownedTavusMark(entry);
        if (mark && isValidId(entry.conversation_id) && entry.status !== 'ended')
          owned.push({
            providerSessionId: entry.conversation_id,
            sessionId: mark[0],
            attemptKey: mark[1],
            createdAt: parseTime(entry.created_at),
          });
      }
      const total = data.total_count;
      const isCounted = typeof total === 'number' && Number.isInteger(total);
      if (isCounted && total >= 0 && seen >= total) return owned;
      if (entries.length === 0 || !isCounted) break;
    }
    throw new IncompleteListingError('Tavus', owned);
  }
}

/**
 * Turns from a Tavus transcript, with Tavus's own timing fields. Entries of other roles are
 * skipped.
 */
export function transcriptTurns(items: unknown): TranscriptTurn[] {
  const entries: unknown[] = Array.isArray(items) ? items : [];
  return entries.filter(isRecord).flatMap((item) => {
    const { role, content } = item;
    if (role !== 'user' && role !== 'assistant') return [];
    const providerMeta: Record<string, unknown> = {};
    for (const key of ['timestamp', 'seconds_from_start', 'duration'])
      if (typeof item[key] === 'number') providerMeta[key] = item[key];
    if (typeof item.inference_id === 'string') providerMeta.inference_id = item.inference_id;
    return transcriptTurn({
      role,
      text: typeof content === 'string' ? content : '',
      provider: 'tavus',
      source: 'provider',
      providerMeta,
    });
  });
}
