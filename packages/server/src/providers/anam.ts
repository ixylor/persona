/** Anam REST adapter. */
import { monotonic, sleep as realSleep, withDeadline } from '../async';
import {
  HttpClient,
  HttpNetworkError,
  HttpStatusError,
  InvalidResponseError,
  ProviderError,
  resourceUrl,
  type Fetch,
  type ProviderResponse,
} from '../http';
import { placeholder } from '../marker';
import {
  attemptKey,
  transcriptTurn,
  type Credentials,
  type Session,
  type TranscriptTurn,
} from '../models';
import { CLIENT_LABEL, hostedAnamLabel, ownedAnamMark, parseTime } from '../ownership';
import {
  brainModeOf,
  languageCode,
  withLanguage,
  type InputMode,
  type Persona,
  type VoiceDetection,
} from '../persona';
import { isRecord } from '../validate';
import {
  IncompleteListingError,
  StopUnconfirmedError,
  type ErrorKind,
  type OwnedCall,
  type ProviderAdapter,
} from './base';

const API = 'https://api.anam.ai/v1';
/** Lifetime of an Anam session token, Anam's minimum. An unused one is worthless after it. */
export const ANAM_TOKEN_SECONDS = 120;
/** Longest total wait between tries of one stop. */
const STOP_DEADLINE_MS = 8000;
const STOP_BACKOFF_MS = [500, 1000, 2000];
const MAX_STOP_RETRIES = 32;
const MIN_STOP_RETRY_MS = 250;
/** Waits between transcript requests while Anam answers `transcript_in_progress`. */
const TRANSCRIPT_RETRY_MS = [1000, 2000, 4000];

/** Anam `voiceDetectionOptions`, ready to send. */
export type VoiceDetectionOptions = Record<string, number>;

/**
 * Anam `voiceDetectionOptions` for each input mode.
 *
 * Push to talk never skips a turn: no silence prompt while the user holds the button. Hands-free
 * uses Anam's own defaults, which wait less in other languages than in English.
 */
export function voiceDetectionSets(
  detection: VoiceDetection | null,
  english = true,
): Record<InputMode, VoiceDetectionOptions> {
  const sensitivity = detection?.endOfSpeechSensitivity ?? null;
  const autoEnd = detection?.silenceBeforeAutoEndTurnSeconds ?? null;
  return {
    push_to_talk: {
      endOfSpeechSensitivity: sensitivity ?? 0.7,
      silenceBeforeAutoEndTurnSeconds: autoEnd ?? 0.8,
      silenceBeforeSkipTurnSeconds: 0,
    },
    hands_free: {
      ...(sensitivity === null ? {} : { endOfSpeechSensitivity: sensitivity }),
      silenceBeforeAutoEndTurnSeconds: autoEnd ?? (english ? 5 : 2),
      silenceBeforeSkipTurnSeconds: detection?.silenceBeforeSkipTurnSeconds ?? 15,
    },
  };
}

/** {@link voiceDetectionSets} for a persona and the language Anam listens for. */
export function personaVoiceDetection(persona: Persona): Record<InputMode, VoiceDetectionOptions> {
  const { anam } = persona.providers;
  const listensFor = anam?.language ?? languageCode(persona);
  const english = persona.language === null || listensFor === null || listensFor.startsWith('en');
  const sets = voiceDetectionSets(anam?.voiceDetection ?? null, english);
  const own = anam?.voiceDetection?.silenceBeforeSkipTurnSeconds ?? null;
  // The application hears about the silence. Anam's own prompts would cost an LLM reply each and
  // make the silence look shorter than it is.
  if (persona.idle && own === null) sets.hands_free.silenceBeforeSkipTurnSeconds = 0;
  return sets;
}

function retryAfterMs(response: ProviderResponse): number {
  const seconds = Number(response.headers.get('retry-after') ?? '1');
  // An HTTP date or garbage: wait a short default.
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : 1000;
}

export interface AnamOptions {
  apiKey: string;
  /** Custom LLM registered by `ixylor-persona setup`. */
  llmId?: string | null;
  /** Narrows listings to the calls of one API key. */
  apiKeyId?: string | null;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  stopDeadlineMs?: number;
}

/** Makes Anam session tokens and stops Anam sessions. */
export class AnamAdapter implements ProviderAdapter {
  readonly name = 'anam';
  readonly filteredListing: boolean;
  /** @internal */
  readonly llmId: string;
  private readonly headers: Record<string, string>;
  private readonly apiKeyId: string | null;
  private readonly http: HttpClient;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly stopDeadlineMs: number;

  constructor(options: AnamOptions) {
    this.headers = { Authorization: `Bearer ${options.apiKey}` };
    this.llmId = options.llmId ?? '';
    this.apiKeyId = options.apiKeyId ?? null;
    this.filteredListing = this.apiKeyId !== null;
    this.http = new HttpClient(options.fetch);
    this.sleep = options.sleep ?? realSleep;
    this.stopDeadlineMs = options.stopDeadlineMs ?? STOP_DEADLINE_MS;
  }

  /** @internal Look up a persona, avatar, voice or LLM. */
  readResource(resource: string, identifier: string): Promise<ProviderResponse> {
    return this.http.get(resourceUrl(`${API}/${resource}`, identifier), { headers: this.headers });
  }

  /** The request for a session token. */
  tokenBody(session: Session, persona: Persona): Record<string, unknown> {
    const { anam } = persona.providers;
    if (!anam) throw new Error('providers.anam missing');
    const hosted = brainModeOf(persona, 'anam') === 'provider';
    const key = attemptKey(session);
    const end = anam.voiceDetection?.silenceBeforeSessionEndSeconds ?? null;
    const voiceDetectionOptions = {
      ...personaVoiceDetection(persona)[session.inputMode],
      // With idle detection the SDK times the silence: Anam's own limit would end the call first.
      silenceBeforeSessionEndSeconds: end ?? (persona.idle ? 0 : 180),
    };
    return {
      personaConfig:
        hosted && anam.personaId
          ? this.savedPersona(session, persona, voiceDetectionOptions)
          : {
              name: persona.name,
              avatarId: anam.avatarId,
              voiceId: anam.voiceId,
              llmId: hosted ? anam.llmId : this.llmId,
              systemPrompt: hosted
                ? withLanguage(persona, anam.promptOverride ?? persona.prompt)
                : placeholder(session.id, key),
              maxSessionLengthSeconds: persona.maxSessionSeconds,
              skipGreeting: persona.greeting === null,
              // Fillers would speak while push to talk keeps the avatar silent. Not in Anam's
              // current schema; turn skip 0 is the documented control for silence prompts.
              useFillerPhrases: false,
              ...(persona.greeting === null ? {} : { initialMessage: persona.greeting }),
              ...(anam.avatarModel ? { avatarModel: anam.avatarModel } : {}),
              ...this.directorNotes(persona),
              ...((anam.language ?? languageCode(persona))
                ? { languageCode: anam.language ?? languageCode(persona) }
                : {}),
              voiceDetectionOptions,
            },
      sessionOptions: { dataRetention: { ...anam.dataRetention } },
      clientLabel: hosted ? hostedAnamLabel(session.id, key) : CLIENT_LABEL,
      maxSessions: 1,
      expiresInSeconds: ANAM_TOKEN_SECONDS,
    };
  }

  private directorNotes(persona: Persona): Record<string, unknown> {
    const notes = Object.entries(persona.providers.anam?.directorNotes ?? {}).filter(
      ([, value]) => value !== null,
    );
    return notes.length ? { directorNotes: Object.fromEntries(notes) } : {};
  }

  private savedPersona(
    session: Session,
    persona: Persona,
    voiceDetectionOptions: VoiceDetectionOptions,
  ): Record<string, unknown> {
    const { anam } = persona.providers;
    // An earlier attempt means this one continues the conversation after a failover.
    const continuing = session.attempts.some((attempt) => attempt.created);
    return {
      personaId: anam?.personaId,
      maxSessionLengthSeconds: persona.maxSessionSeconds,
      voiceDetectionOptions,
      ...(anam?.avatarId ? { avatarId: anam.avatarId } : {}),
      ...(anam?.voiceId ? { voiceId: anam.voiceId } : {}),
      // A saved persona keeps its own prompt: the persona prompt may be private instructions for
      // this server's brain. Only an explicit override replaces it.
      ...(anam?.promptOverride ? { systemPrompt: withLanguage(persona, anam.promptOverride) } : {}),
      // The saved greeting is for the first start only.
      ...(persona.greeting !== null
        ? { initialMessage: persona.greeting }
        : continuing
          ? { skipGreeting: true }
          : {}),
    };
  }

  async start(
    session: Session,
    persona: Persona,
    options: { signal?: AbortSignal } = {},
  ): Promise<Credentials> {
    const response = await this.http.post(`${API}/auth/session-token`, {
      headers: this.headers,
      body: this.tokenBody(session, persona),
      ...options,
    });
    const data = response.check().json();
    const token = isRecord(data) ? data.sessionToken : null;
    if (typeof token !== 'string' || !token)
      throw new InvalidResponseError('Anam returned no session token');
    return { type: 'anam', session_token: token };
  }

  /**
   * Stop a paid Anam session. 200 confirms it, also for a session that had ended already. 404 is
   * unclear, because Anam gives it for sessions that still run: the session is looked up and counts
   * as stopped only with an end time. 502 and 503 are tried again for a few seconds.
   */
  async stop(providerSessionId: string): Promise<void> {
    const deadline = monotonic() + this.stopDeadlineMs;
    const backoff = STOP_BACKOFF_MS.values();
    const url = `${resourceUrl(`${API}/sessions`, providerSessionId)}/stop`;
    const ask = (): Promise<ProviderResponse> => this.http.post(url, { headers: this.headers });
    let response = await ask();
    for (let retry = 0; retry < MAX_STOP_RETRIES; retry += 1) {
      let delay: number | undefined;
      if (response.status === 502) delay = backoff.next().value;
      else if (response.status === 503) delay = Math.max(MIN_STOP_RETRY_MS, retryAfterMs(response));
      if (delay === undefined || delay >= deadline - monotonic()) break;
      response = await withDeadline(this.sleep(delay).then(ask), deadline);
    }
    if (response.status === 404) await this.confirmEnded(providerSessionId);
    else response.check();
  }

  private async confirmEnded(providerSessionId: string): Promise<void> {
    let data: Record<string, unknown>;
    try {
      data = await this.readSession(providerSessionId);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      throw new StopUnconfirmedError('Anam stop 404 and session lookup failed', { cause: error });
    }
    if (data.endTime === null || data.endTime === undefined)
      throw new StopUnconfirmedError('Anam stop 404 and session not ended');
  }

  private async readSession(providerSessionId: string): Promise<Record<string, unknown>> {
    const response = await this.readResource('sessions', providerSessionId);
    const data = response.check().json();
    return isRecord(data) ? data : {};
  }

  /**
   * HTTP errors, also 404, throw so the server asks again: Anam answers 404 for a session made
   * moments ago, so that does not prove it is foreign.
   */
  async verifyOwner(providerSessionId: string, sessionId: string): Promise<boolean> {
    return ownedAnamMark(await this.readSession(providerSessionId))?.[0] === sessionId;
  }

  async ownedAttempt(providerSessionId: string, sessionId: string): Promise<string | null> {
    const mark = ownedAnamMark(await this.readSession(providerSessionId));
    return mark?.[0] === sessionId ? mark[1] : null;
  }

  /**
   * Read Anam's transcript with its timing fields. It is ready some seconds after the call; until
   * then Anam answers 404 `transcript_in_progress`. `null` when there is none.
   */
  async fetchTranscript(providerSessionId: string): Promise<TranscriptTurn[] | null> {
    const url = `${resourceUrl(`${API}/sessions`, providerSessionId)}/transcript`;
    let response = await this.http.get(url, { headers: this.headers });
    for (const delay of TRANSCRIPT_RETRY_MS) {
      if (response.status !== 404 || !response.text.includes('transcript_in_progress')) break;
      await this.sleep(delay);
      response = await this.http.get(url, { headers: this.headers });
    }
    if (response.status === 404 || response.status === 410) return null;
    const data = response.check().json();
    const entries: unknown = Array.isArray(data) ? data : isRecord(data) ? data.messages : [];
    return (Array.isArray(entries) ? entries : []).filter(isRecord).flatMap((entry) => {
      const { role } = entry;
      const text = entry.message ?? entry.content;
      if (typeof text !== 'string' || typeof role !== 'string') return [];
      if (!['user', 'persona', 'assistant'].includes(role)) return [];
      return transcriptTurn({
        role: role === 'user' ? 'user' : 'assistant',
        text,
        provider: 'anam',
        source: 'provider',
        interrupted: Boolean(entry.wasInterrupted ?? entry.interrupted),
        providerMeta: transcriptMeta(entry),
      });
    });
  }

  classifyError(error: unknown): ErrorKind {
    if (error instanceof HttpNetworkError) return 'failover';
    if (error instanceof HttpStatusError) {
      const { status } = error;
      if (status === 402 || status === 429 || status >= 500) return 'failover'; // no credit, too many, down
      if ([400, 401, 403, 422].includes(status)) return 'config';
    }
    return 'fatal';
  }

  /** Open sessions of the whole Anam account, including those of other apps. */
  async accountActiveCount(): Promise<number> {
    const response = await this.http.get(`${API}/sessions/concurrency`, { headers: this.headers });
    const data = response.check().json();
    const active = isRecord(data) ? data.active : 0;
    return typeof active === 'number' && Number.isInteger(active) ? active : 0;
  }

  /**
   * List open Anam sessions this SDK made. The filter only shortens the listing: every entry must
   * still carry both marks and no end time. Throws {@link IncompleteListingError} when it breaks off.
   */
  async listActive(options: { maxPages?: number } = {}): Promise<OwnedCall[]> {
    const owned: OwnedCall[] = [];
    const maxPages = options.maxPages ?? 50;
    for (let page = 1; page <= maxPages; page += 1) {
      const response = await this.http.get(`${API}/sessions`, {
        headers: this.headers,
        query: {
          perPage: 100,
          page,
          active: 'true',
          search: CLIENT_LABEL,
          ...(this.apiKeyId ? { apiKeyId: this.apiKeyId } : {}),
        },
      });
      const data = response.check().json();
      if (!isRecord(data) || !Array.isArray(data.data)) break;
      for (const entry of data.data.filter(isRecord)) {
        const mark = ownedAnamMark(entry);
        const { id, endTime } = entry;
        if (mark && typeof id === 'string' && (endTime === null || endTime === undefined))
          owned.push({
            providerSessionId: id,
            sessionId: mark[0],
            attemptKey: mark[1],
            createdAt: parseTime(entry.startTime) ?? parseTime(entry.createdAt),
          });
      }
      const { meta } = data;
      if (!isRecord(meta) || !('next' in meta)) break;
      if (meta.next === null) {
        const last = meta.lastPage;
        // The last page has no next one; anything else broke off in the middle.
        if (typeof last !== 'number' || !Number.isInteger(last) || last <= page) return owned;
        break;
      }
      if (data.data.length === 0 || meta.next !== page + 1) break;
    }
    throw new IncompleteListingError('Anam', owned);
  }
}

/** Anam's own timing and interruption fields of one message, with the names used everywhere. */
function transcriptMeta(entry: Record<string, unknown>): Record<string, unknown> {
  const { timestamp, speakingDurationSeconds, wasInterrupted } = entry;
  return {
    ...(typeof timestamp === 'string' ? { timestamp } : {}),
    ...(typeof speakingDurationSeconds === 'number'
      ? { speaking_duration_seconds: speakingDurationSeconds }
      : {}),
    ...(typeof wasInterrupted === 'boolean' ? { was_interrupted: wasInterrupted } : {}),
  };
}
