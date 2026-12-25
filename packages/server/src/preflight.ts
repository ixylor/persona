/** Checks with the providers before a paid call, each with a time limit. */
import { randomUUID } from 'node:crypto';
import { errorClass, monotonic, TimeoutError, withDeadline, withTimeout } from './async';
import { FallbackBrain } from './brains/fallback';
import { checkBrainEnv } from './brains/registry';
import type { Brain } from './brains/types';
import type { Env } from './config';
import {
  definiteRejection,
  PersonaConfigError,
  SessionStartError,
  unauthorizedError,
} from './errors';
import { InvalidResponseError, isUnavailable, type ProviderResponse } from './http';
import { logEvent, type Logger } from './logging';
import { addSeconds, BrainContext, type Clock } from './models';
import {
  brainModeOf,
  cameraFor,
  cameraPreference,
  languageCode,
  resolvedOrder,
  usesSdkBrain,
  type CameraMode,
  type Persona,
  type ProviderName,
} from './persona';
import { AnamAdapter } from './providers/anam';
import type { ProviderAdapter } from './providers/base';
import { palBrainUrl, TavusAdapter } from './providers/tavus';
import { dropOldest } from './store';
import { isRecord } from './validate';

/**
 * How much is checked before a call: `ids` looks up every id, `strict` also asks Tavus about the
 * combination and the LLM for a word, `none` trusts the persona.
 */
export type CheckLevel = 'none' | 'ids' | 'strict';

/** What a successful check found. */
export interface ValidationReport {
  readonly ok: true;
  readonly check: CheckLevel;
  /** The providers a call would use now. */
  providers: ProviderName[];
  /** The built-in chain's first model, when this server writes the replies. */
  primaryLlm: string | null;
  /** Fallback providers that could not be checked and are left out for now. */
  warnings: { provider: ProviderName; code: 'preflight_unavailable' }[];
  /** `off` when none of the providers accepts a camera. */
  camera: CameraMode;
}

/** How long a good answer is remembered. */
const ID_SECONDS = 600;
const BRAIN_SECONDS = 180;
const MAX_REMEMBERED = 512;

interface Resource {
  provider: ProviderName;
  kind: string;
  id: string;
  field: string;
  /** It must call this server's brain. */
  mustUseBrain?: boolean;
  /** It must be able to use the camera. */
  mustSee?: boolean;
}

function resourceError(resource: Resource, suffix: string, message: string): SessionStartError {
  const { provider, kind, field } = resource;
  return new SessionStartError(`${provider}_${kind}_${suffix}`, message, { provider, field });
}

/** Run checks side by side. A definite error wins over a temporary one. */
async function sideBySide(checks: Promise<unknown>[]): Promise<void> {
  const failures = (await Promise.allSettled(checks))
    .filter((result) => result.status === 'rejected')
    .map((result): unknown => result.reason);
  if (failures.length === 0) return;
  throw (
    failures.find((error) => error instanceof PersonaConfigError) ??
    failures.find((error) => error instanceof SessionStartError && error.httpStatus === 422) ??
    failures[0]
  );
}

/** The brain cannot answer. The name, if any, is the model that is missing. */
export function brainError(name: string | null, httpStatus = 422): SessionStartError {
  const llm = name === null ? null : name.slice(0, 64);
  return new SessionStartError(
    'brain_unavailable',
    llm ? `Brain '${llm}' is unavailable.` : 'The custom brain is unavailable.',
    { field: 'brain.order', httpStatus, details: llm ? [{ llm }] : null },
  );
}

function canSee(pal: unknown): boolean {
  const layers = isRecord(pal) ? pal.layers : null;
  const perception = isRecord(layers) ? layers.perception : null;
  const model = isRecord(perception) ? perception.perception_model : null;
  return typeof model === 'string' && model !== '' && model !== 'off';
}

/** The brain of a server as pre-flight sees it. */
export interface PreflightBrain {
  brain: Brain | null;
  /** The environment its built-in models were read from, if they were. */
  env: Env | null;
}

export interface PreflightResult {
  report: ValidationReport;
  /** The PAL found or made for this persona's own Tavus settings. */
  runtimePalId: string | null;
}

export class Preflight {
  private readonly remembered = new Map<string, Date>();

  constructor(
    private readonly clock: Clock,
    private readonly timeoutMs: number,
    /** Address of this server for the providers. */
    private readonly mount: string,
    private readonly logger: Logger,
  ) {}

  /** Check a prepared persona. Throws {@link SessionStartError}. */
  async run(
    persona: Persona,
    check: CheckLevel,
    adapters: ReadonlyMap<ProviderName, ProviderAdapter>,
    { brain, env }: PreflightBrain,
  ): Promise<PreflightResult> {
    const order = resolvedOrder(persona);
    // What can be known here fails first, before any provider is asked anything.
    const { tavus } = persona.providers;
    const tavusAdapter = order.includes('tavus') ? adapters.get('tavus') : undefined;
    if (tavus && tavusAdapter instanceof TavusAdapter && tavusAdapter.needsRuntimePal(persona))
      tavusAdapter.runtimeBody(tavus);
    const llms =
      usesSdkBrain(persona) && brain instanceof FallbackBrain
        ? (persona.brain.order ?? brain.order)
        : [];
    const primary = llms[0] ?? null;
    const report: ValidationReport = {
      ok: true,
      check,
      providers: [...order],
      primaryLlm: primary,
      warnings: [],
      camera: cameraFor(persona, order),
    };
    if (check === 'none') return { report, runtimePalId: null };
    if (usesSdkBrain(persona)) checkBrain(llms, brain, env);

    let runtimePalId: string | null = null;
    await sideBySide(
      order.map(async (name, index) => {
        const adapter = adapters.get(name);
        try {
          if (adapter instanceof AnamAdapter) await this.anam(adapter, persona);
          else if (adapter instanceof TavusAdapter)
            runtimePalId = await this.tavus(adapter, persona, check);
        } catch (error) {
          if (!isUnavailable(error)) throw error;
          const isPrimary = index === 0;
          logEvent(
            this.logger,
            'warn',
            isPrimary ? 'preflight.provider_failed' : 'preflight.fallback_skipped',
            { provider: name, error_class: errorClass(error) },
          );
          if (isPrimary)
            throw new SessionStartError(
              'preflight_unavailable',
              'Pre-flight validation is temporarily unavailable.',
              { provider: name, httpStatus: 503 },
            );
          report.warnings.push({ provider: name, code: 'preflight_unavailable' });
        }
      }),
    );
    report.providers = order.filter(
      (name) => !report.warnings.some((warning) => warning.provider === name),
    );
    report.camera = cameraFor(persona, report.providers);
    // What the brain needs counts only for the providers that are left.
    const answering = report.providers.find((name) => brainModeOf(persona, name) === 'sdk');
    if (answering === undefined) report.primaryLlm = null;
    else if (check === 'strict' && primary !== null && brain instanceof FallbackBrain)
      await this.probeBrain(brain, primary, persona, answering);
    return { report, runtimePalId };
  }

  private isRemembered(key: string): boolean {
    const until = this.remembered.get(key);
    if (until === undefined) return false;
    this.remembered.delete(key);
    if (until <= this.clock()) return false;
    this.remembered.set(key, until); // used just now
    return true;
  }

  private remember(key: string, seconds: number): void {
    this.remembered.delete(key);
    this.remembered.set(key, addSeconds(this.clock(), seconds));
    dropOldest(this.remembered, MAX_REMEMBERED);
  }

  private deadline(): number {
    return monotonic() + this.timeoutMs;
  }

  /** Look up one resource, unless a good answer is still remembered. */
  private async lookUp(
    resource: Resource,
    read: () => Promise<ProviderResponse>,
    deadline: number,
  ): Promise<void> {
    const { provider, kind, id, field, mustUseBrain = false, mustSee = false } = resource;
    const key = JSON.stringify([provider, kind, id, mustUseBrain, mustSee]);
    if (this.isRemembered(key)) return;
    if (monotonic() >= deadline) throw new TimeoutError('Pre-flight deadline reached');
    const response = await withDeadline(read(), deadline);
    if (provider === 'tavus' && response.status === 400)
      throw resourceError(resource, 'not_found', `The configured ${kind} was not found.`);
    // A definite no is a configuration error for every provider, first or fallback. Only one that
    // is unavailable may be skipped.
    const rejection = definiteRejection(provider, response.status, kind, field);
    if (rejection) throw rejection;
    response.check();
    if (kind === 'face') {
      const data = response.json();
      if (!isRecord(data) || typeof data.status !== 'string')
        throw new InvalidResponseError('Missing Tavus face status');
      if (data.status !== 'completed')
        throw resourceError(resource, 'not_ready', 'The Tavus face is still unavailable.');
    } else if (kind === 'llm' && mustUseBrain) {
      const data = response.json();
      const urls: unknown[] = isRecord(data) && Array.isArray(data.urls) ? data.urls : [];
      const isOurs = (item: unknown): boolean =>
        isRecord(item) && item.url === `${this.mount}/brain`;
      if (urls.length === 0 || !urls.every(isOurs))
        throw resourceError(
          resource,
          'foreign',
          "The Anam LLM does not use this deployment's brain.",
        );
    } else if (kind === 'pal') {
      const data = response.json();
      if (mustUseBrain && palBrainUrl(data) !== `${this.mount}/brain/v1`)
        throw resourceError(
          resource,
          'foreign',
          "The Tavus PAL does not use this deployment's brain.",
        );
      if (mustSee && !canSee(data))
        throw resourceError(
          resource,
          'camera_unavailable',
          'The Tavus PAL has no perception for the camera.',
        );
    }
    this.remember(key, ID_SECONDS);
  }

  private async anam(adapter: AnamAdapter, persona: Persona): Promise<void> {
    const { anam } = persona.providers;
    if (!anam) return;
    const isSdk = brainModeOf(persona, 'anam') === 'sdk';
    const deadline = this.deadline();
    const check = async (
      kind: 'persona' | 'avatar' | 'voice' | 'llm',
      id: string | null,
      field = `providers.anam.${kind}_id`,
    ): Promise<void> => {
      if (id === null) return;
      await this.lookUp(
        { provider: 'anam', kind, id, field, mustUseBrain: isSdk && kind === 'llm' },
        () => adapter.readResource(`${kind}s`, id),
        deadline,
      );
    };
    const isSaved = !isSdk && anam.personaId !== null;
    await sideBySide([
      ...(isSaved ? [check('persona', anam.personaId)] : []),
      check('avatar', anam.avatarId),
      check('voice', anam.voiceId),
      ...(isSaved
        ? []
        : [isSdk ? check('llm', adapter.llmId, 'ANAM_LLM_ID') : check('llm', anam.llmId)]),
    ]);
  }

  private async tavus(
    adapter: TavusAdapter,
    persona: Persona,
    check: CheckLevel,
  ): Promise<string | null> {
    const { tavus } = persona.providers;
    if (!tavus) return null;
    const isRuntime = adapter.needsRuntimePal(persona);
    const deadline = this.deadline();
    const field = tavus.palId || isRuntime ? 'providers.tavus.pal_id' : 'TAVUS_PAL_ID';
    const checkFace = (): Promise<void> =>
      this.lookUp(
        { provider: 'tavus', kind: 'face', id: tavus.faceId, field: 'providers.tavus.face_id' },
        () => adapter.getFace(tavus.faceId),
        deadline,
      );
    const checkPal = (id: string, until: number): Promise<void> =>
      this.lookUp(
        {
          provider: 'tavus',
          kind: 'pal',
          id,
          field,
          mustUseBrain: brainModeOf(persona, 'tavus') === 'sdk',
          // An explicit PAL's own perception decides whether it can use the camera.
          mustSee: cameraPreference(persona) !== 'off' && tavus.palId !== null,
        },
        () => adapter.getPal(id),
        until,
      );
    let palId: string;
    if (isRuntime) {
      await checkFace();
      palId = await withDeadline(
        adapter.runtimePal(tavus, (id) => checkPal(id, this.deadline())),
        deadline,
      );
    } else {
      palId = tavus.palId ?? adapter.defaultPalId ?? '';
      await sideBySide([checkFace(), checkPal(palId, deadline)]);
    }
    if (check === 'strict') {
      const response = await withDeadline(
        adapter.testConversation(tavus.faceId, palId, languageCode(persona)),
        deadline,
      );
      if (response.status === 401 || response.status === 403) throw unauthorizedError('tavus');
      if ([400, 404, 422].includes(response.status))
        throw new SessionStartError(
          'tavus_combination_invalid',
          persona.language === null
            ? 'Tavus rejected the face and PAL combination.'
            : 'Tavus rejected the combination of face, PAL and language.',
          { provider: 'tavus', field },
        );
      response.check();
    }
    return isRuntime ? palId : null;
  }

  private async probeBrain(
    brain: FallbackBrain,
    primary: string,
    persona: Persona,
    provider: ProviderName,
  ): Promise<void> {
    const key = JSON.stringify(['brain', primary]);
    if (this.isRemembered(key)) return;
    const stop = new AbortController();
    const context = new BrainContext({
      persona: { ...persona, prompt: 'Respond with one word.' },
      sessionId: `preflight-${randomUUID()}`,
      messages: [],
      metadata: {},
      provider,
      signal: stop.signal,
    });
    try {
      await withTimeout(brain.probe(primary, context), this.timeoutMs * 0.9);
    } catch (error) {
      logEvent(this.logger, 'warn', 'preflight.brain_failed', {
        llm: primary,
        error_class: errorClass(error),
      });
      throw brainError(primary, 503);
    } finally {
      stop.abort();
    }
    this.remember(key, BRAIN_SECONDS);
  }
}

function checkBrain(llms: readonly string[], brain: Brain | null, env: Env | null): void {
  for (const llm of llms) {
    try {
      if (env) checkBrainEnv([llm], env);
    } catch {
      throw brainError(llm);
    }
    if (brain instanceof FallbackBrain && !brain.has(llm)) throw brainError(llm);
  }
  if (brain === null) throw brainError(null);
}
