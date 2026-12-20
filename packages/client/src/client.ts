import { Api, customerGrant, validateCustomerGrant } from './api';
import type { InputMode } from './turn';
import type { SessionGrant } from './api';
import type { AdapterFactory } from './adapters/types';
import { DeviceManager } from './media';
import type { MediaPermissions } from './media';
import { PersonaSession } from './session';
import { browserClock } from './timers';
import type { Clock } from './timers';
import { PersonaError } from './errors';
import { createLogger } from './logger';
import type { Logger } from './logger';
import { defaultAdapterFactories, type ProviderName } from './providers';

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
/** Options for {@link PersonaClient.connect}. */
export interface ConnectOptions {
  /** A server-registered persona for the SDK route. */
  persona?: string;
  /** JSON from a customer endpoint, validated before any SDK call. */
  grant?: unknown;
  /** Request a customer grant after microphone permission. Return a Response or its JSON. */
  createSession?: (options: { inputMode?: InputMode }) => Promise<unknown>;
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
}
/** Creates persona sessions and owns local media devices. */
export class PersonaClient {
  /** Local media device manager, usable before connecting. */
  readonly devices = new DeviceManager();
  /** The connect in flight, shared by concurrent calls. */
  private connecting?: Promise<PersonaSession>;
  private readonly api: Api;
  private readonly factories: Partial<Record<ProviderName, AdapterFactory>>;
  private readonly clock: Clock;
  private readonly logger: Logger;
  constructor(options: PersonaClientOptions) {
    this.api = new Api(
      options.baseUrl.replace(/\/$/, ''),
      // Never store the global as a method: browsers reject `fetch` called with another
      // receiver ("Illegal invocation"). Resolve it per call so later polyfills apply.
      options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
      options.headers ?? (() => ({})),
    );
    this.clock = options.clock ?? browserClock;
    this.logger = options.logger ?? createLogger(options.debug);
    this.factories = {
      ...defaultAdapterFactories(this.logger),
      ...options.adapterFactories,
    };
  }
  /**
   * Create and connect a persona session. With `createSession` or `persona`, the server creates
   * the session after microphone permission. A supplied grant starts heartbeating immediately.
   * Aborting `signal` rejects with code `aborted` and ends any session already created.
   *
   * One connect at a time: a call made while another is in flight returns that same promise
   * (its options are ignored), so a double click never opens two microphones or sessions.
   */
  connect(options: ConnectOptions): Promise<PersonaSession> {
    if (this.connecting) return this.connecting;
    const pending = this.connectOnce(options);
    const release = (): void => {
      if (this.connecting === pending) this.connecting = undefined;
    };
    this.connecting = pending;
    // An aborted connect frees the slot at once, so the next mount can start its own.
    options.signal?.addEventListener('abort', release, { once: true });
    void pending
      .catch(() => undefined)
      .finally(() => {
        release();
        options.signal?.removeEventListener('abort', release);
      });
    return pending;
  }
  private async connectOnce(options: ConnectOptions): Promise<PersonaSession> {
    const { signal } = options;
    const provided = options.grant === undefined ? undefined : validateCustomerGrant(options.grant);
    const disposeGrant = (late: SessionGrant): void => {
      void this.api.end(late.session_id, late.client_token).catch((cleanup: unknown) => {
        this.logger.warn('session.abort_cleanup_failed', { code: errorCode(cleanup) });
      });
    };
    const open = (grant: SessionGrant, heartbeatImmediately = false): PersonaSession =>
      new PersonaSession(
        grant,
        this.api,
        this.factories,
        this.devices,
        this.clock,
        options.container,
        this.logger,
        options.devices,
        options.inputMode,
        heartbeatImmediately,
      );
    let session: PersonaSession | undefined;
    let acquired = false;
    try {
      if (signal?.aborted) throw aborted();
      if (provided) session = open(provided, true);
      acquired = await this.acquireMicrophone(signal, options.devices?.mic);
      if (signal?.aborted) throw aborted();
    } catch (cause) {
      if (acquired) this.devices.stop();
      if (session) {
        void session.end().catch((cleanup: unknown) => {
          this.logger.warn('session.abort_cleanup_failed', { code: errorCode(cleanup) });
        });
      } else if (provided) disposeGrant(provided);
      throw cause;
    }
    const createSession = options.createSession;
    let grant = provided;
    if (!grant) {
      const creating = createSession
        ? Promise.resolve()
            .then(() => createSession({ inputMode: options.inputMode }))
            .then(customerGrant)
        : this.api.create(options.persona, options.metadata, options.inputMode);
      try {
        grant = await untilAborted(creating, signal);
      } catch (cause) {
        if (acquired) this.devices.stop();
        if (signal?.aborted) {
          // The server may still create the session: end it as soon as its id is known.
          creating.then(disposeGrant).catch((cleanup: unknown) => {
            this.logger.warn('session.abort_cleanup_failed', { code: errorCode(cleanup) });
          });
          throw aborted();
        }
        throw cause;
      }
    }
    this.logger.info('session.created', { session_id: grant.session_id, provider: grant.provider });
    const active = session ?? open(grant);
    try {
      options.onSession?.(active);
    } catch (cause) {
      this.logger.error('session.observer_failed', {
        session_id: grant.session_id,
        error_class: cause instanceof Error ? cause.name : 'unknown',
      });
    }
    const onAbort = (): void => {
      void active.end().catch((cause: unknown) => {
        this.logger.warn('session.abort_cleanup_failed', {
          session_id: grant.session_id,
          code: errorCode(cause),
        });
      });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await active.connect();
      if (signal?.aborted) throw aborted();
    } catch (cause) {
      // The microphone this call opened must not stay on after a failed connect.
      if (acquired) this.devices.stop();
      // The connect failure is the error to report; a cleanup failure is logged.
      await active.end().catch((cleanup: unknown) => {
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
    return active;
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
