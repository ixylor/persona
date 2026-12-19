import { Api } from './api';
import type { InputMode } from './turn';
import type { SessionGrant } from './api';
import type { AdapterFactory } from './adapters/types';
import { AnamAdapter } from './adapters/anam';
import { TavusAdapter } from './adapters/tavus';
import { DeviceManager } from './media';
import type { MediaPermissions } from './media';
import { PersonaSession } from './session';
import { browserClock } from './timers';
import type { Clock } from './timers';
import { PersonaError } from './errors';
import { createLogger } from './logger';
import type { Logger } from './logger';
import type { ProviderName } from './providers';

function aborted(): PersonaError {
  return new PersonaError('aborted', 'Connection was aborted');
}
/** Settle with `promise`, or reject with `aborted` as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  let onAbort = (): void => undefined;
  const abort = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(aborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abort]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}
function errorCode(cause: unknown): string {
  return cause instanceof PersonaError ? cause.code : 'unknown';
}
/** Browser client configuration. */
export interface PersonaClientOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  headers?: () => Record<string, string>;
  /** Replace the adapter of a provider (tests, custom transports). */
  adapterFactories?: Partial<Record<ProviderName, AdapterFactory>>;
  clock?: Clock;
  logger?: Logger;
  debug?: boolean;
}
/** Creates persona sessions and owns local media devices. */
export class PersonaClient {
  /** Local media device manager, usable before connecting. */
  readonly devices = new DeviceManager();
  private readonly api: Api;
  private readonly factories: Partial<Record<ProviderName, AdapterFactory>>;
  private readonly clock: Clock;
  private readonly logger: Logger;
  constructor(options: PersonaClientOptions) {
    this.api = new Api(
      options.baseUrl.replace(/\/$/, ''),
      options.fetch ?? fetch,
      options.headers ?? (() => ({})),
    );
    this.clock = options.clock ?? browserClock;
    this.logger = options.logger ?? createLogger(options.debug);
    // The adapter registry: one entry per provider, looked up by the grant's provider name.
    this.factories = {
      anam: () => new AnamAdapter(undefined, this.logger),
      tavus: () => new TavusAdapter(undefined, this.logger),
      ...options.adapterFactories,
    };
  }
  /**
   * Create and connect a new persona session. The microphone is acquired before the server
   * creates a (billable) provider session, so an ignored or denied prompt creates nothing.
   * Aborting `signal` rejects with code `aborted` and ends any session already created.
   */
  async connect(options: {
    persona: string;
    metadata?: Record<string, unknown>;
    container?: HTMLElement;
    signal?: AbortSignal;
    /**
     * Input mode from the first moment: sent with the create request, so a push-to-talk
     * session never has an open microphone before its first hold.
     */
    inputMode?: InputMode;
    /** Device ids chosen before connecting (mic, camera, speaker). */
    devices?: { mic?: string; camera?: string; speaker?: string };
    /**
     * Called with the session as soon as it exists, before its provider starts, so
     * observers subscribe in time for the initial failover, early captions and provider
     * events. A throwing callback is logged and does not stop the connect.
     */
    onSession?: (session: PersonaSession) => void;
  }): Promise<PersonaSession> {
    const { signal } = options;
    if (signal?.aborted) throw aborted();
    const acquired = await this.acquireMicrophone(signal, options.devices?.mic);
    const creating = this.api.create(options.persona, options.metadata, options.inputMode);
    let grant: SessionGrant;
    try {
      grant = await untilAborted(creating, signal);
    } catch (cause) {
      if (acquired) this.devices.stop();
      if (signal?.aborted) {
        // The server may still create the session: end it as soon as its id is known.
        creating
          .then((late) => this.api.end(late.session_id, late.client_token))
          .catch((cleanup: unknown) => {
            this.logger.warn('session.abort_cleanup_failed', { code: errorCode(cleanup) });
          });
        throw aborted();
      }
      throw cause;
    }
    this.logger.info('session.created', { session_id: grant.session_id, provider: grant.provider });
    const session = new PersonaSession(
      grant,
      this.api,
      this.factories,
      this.devices,
      this.clock,
      options.container,
      this.logger,
      options.devices,
    );
    try {
      options.onSession?.(session);
    } catch (cause) {
      this.logger.error('session.observer_failed', {
        session_id: grant.session_id,
        error_class: cause instanceof Error ? cause.name : 'unknown',
      });
    }
    const onAbort = (): void => {
      void session.end().catch((cause: unknown) => {
        this.logger.warn('session.abort_cleanup_failed', {
          session_id: grant.session_id,
          code: errorCode(cause),
        });
      });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await session.connect();
      if (signal?.aborted) throw aborted();
    } catch (cause) {
      // The microphone this call opened must not stay on after a failed connect.
      if (acquired) this.devices.stop();
      // The connect failure is the error to report; a cleanup failure is logged.
      await session.end().catch((cleanup: unknown) => {
        this.logger.warn('session.connect_cleanup_failed', {
          session_id: grant.session_id,
          code: errorCode(cleanup),
        });
      });
      throw cause instanceof PersonaError
        ? cause
        : new PersonaError('connect_error', 'Could not connect', grant.provider, cause);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return session;
  }
  /** Request the microphone unless already held; returns whether this call acquired it. */
  private async acquireMicrophone(signal?: AbortSignal, micId?: string): Promise<boolean> {
    if (this.devices.getStream()?.getAudioTracks().length) return false;
    let permission: MediaPermissions;
    try {
      permission = await untilAborted(
        this.devices.requestPermissions({
          audio: micId ? { deviceId: { exact: micId } } : true,
          video: false,
        }),
        signal,
      );
    } catch (cause) {
      // Abort during the prompt: invalidate it so a late grant stops its tracks at once.
      if (signal?.aborted) this.devices.stop();
      throw cause;
    }
    this.logger.info('media.permission', { audio: permission.audio, video: permission.video });
    if (permission.audio === 'denied')
      throw new PersonaError('mic_permission_denied', 'Microphone permission denied');
    return true;
  }
  /** Enumerate local devices. */
  listDevices(): Promise<MediaDeviceInfo[]> {
    return this.devices.listDevices();
  }
  /** Request local media permissions. */
  requestPermissions(options: { audio: boolean; video: boolean }): Promise<MediaPermissions> {
    return this.devices.requestPermissions(options);
  }
  /** Subscribe to browser device changes. */
  onDeviceChange(callback: () => void): () => void {
    return this.devices.onDeviceChange(callback);
  }
  /** Get a local camera preview stream. */
  getPreviewStream(): MediaStream | undefined {
    return this.devices.getPreviewStream();
  }
}
