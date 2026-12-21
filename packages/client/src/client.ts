import { Api, customerGrant, validateCustomerGrant } from './api';
import type { InputMode } from './turn';
import type { SessionGrant } from './api';
import type { AdapterFactory } from './adapters/types';
import { DeviceManager, liveMicrophone, microphoneNotReady } from './media';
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
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abort]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}
function errorCode(cause: unknown): string {
  return cause instanceof PersonaError ? cause.code : 'unknown';
}
function microphoneError(cause: unknown): unknown {
  const browserError = cause instanceof PersonaError ? cause.cause : cause;
  if (browserError instanceof DOMException) {
    switch (browserError.name) {
      case 'NotFoundError':
      case 'OverconstrainedError':
        return new PersonaError(
          'mic_not_found',
          'No matching microphone was found.',
          undefined,
          browserError,
        );
      case 'NotReadableError':
        return new PersonaError(
          'mic_in_use',
          'Could not open the microphone. Close other apps using it and retry.',
          undefined,
          browserError,
        );
    }
  }
  return cause;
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
  /** Validated JSON from a customer endpoint. Call `prepareMicrophone` before fetching it. */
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
/** Browser-only options for {@link PersonaClient.prepareMicrophone}. */
export interface PrepareMicrophoneOptions {
  /** Microphone selected by the user. Omit to reuse the current mic or open the browser default. */
  deviceId?: string;
  /** Cancel the permission wait and release any track that arrives after cancellation. */
  signal?: AbortSignal;
}
/** Creates persona sessions and owns local media devices. */
export class PersonaClient {
  /** Local media device manager, usable before connecting. */
  readonly devices = new DeviceManager();
  /** The connect in flight, shared by concurrent calls. */
  private connecting?: Promise<PersonaSession>;
  private microphoneRequest?: AbortController;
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
   * Open a working microphone before requesting a session grant. This makes no server calls.
   * The client keeps the track for the next connect. Call {@link releaseMicrophone} if cancelled.
   * Rejects with a `PersonaError` if access is denied, unavailable, or cancelled.
   */
  async prepareMicrophone({ deviceId, signal }: PrepareMicrophoneOptions = {}): Promise<void> {
    if (signal?.aborted) throw aborted();
    this.microphoneRequest?.abort();
    if (liveMicrophone(this.devices.getStream(), deviceId)) return;

    const request = new AbortController();
    this.microphoneRequest = request;
    const cancel = (): void => {
      request.abort();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const permission = await untilAborted(
        this.devices.requestPermissions(
          { audio: deviceId ? { deviceId: { exact: deviceId } } : true, video: false },
          request.signal,
        ),
        request.signal,
      );
      this.logger.info('media.permission', { audio: permission.audio, video: permission.video });
      if (permission.audio === 'denied')
        throw new PersonaError('mic_permission_denied', 'Microphone permission denied');
      if (!liveMicrophone(this.devices.getStream()))
        throw new PersonaError('mic_not_found', 'No working microphone was found.');
    } catch (cause) {
      throw microphoneError(cause);
    } finally {
      if (this.microphoneRequest === request) this.microphoneRequest = undefined;
      signal?.removeEventListener('abort', cancel);
    }
  }
  /** Cancel browser pre-flight and release the microphone when abandoning a start before connect. */
  releaseMicrophone(): void {
    this.microphoneRequest?.abort();
    this.devices
      .getStream()
      ?.getAudioTracks()
      .forEach((track) => {
        track.stop();
      });
  }
  /**
   * Create and connect a persona session. With `createSession` or `persona`, the server creates
   * the session after microphone pre-flight. With a supplied grant, use `prepareMicrophone`
   * before fetching the grant. A grant supplied without a ready microphone is ended.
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
    const disposeGrant = async (unused: SessionGrant): Promise<void> => {
      await this.api
        .end(unused.session_id, unused.client_token, this.clock)
        .catch((cleanup: unknown) => {
          this.logger.warn('session.abort_cleanup_failed', { code: errorCode(cleanup) });
        });
    };
    let microphone: MediaStreamTrack | undefined;
    let grant = provided;
    let active: PersonaSession;
    try {
      if (signal?.aborted) throw aborted();
      const deviceId = options.devices?.mic;
      if (!provided) await this.prepareMicrophone({ deviceId, signal });
      microphone = liveMicrophone(this.devices.getStream(), deviceId);
      if (signal?.aborted) throw aborted();
      if (!microphone) throw microphoneNotReady();

      if (!grant) {
        const creating = options.createSession
          ? this.createCustomerSession(options.createSession, options.inputMode)
          : this.api.create(options.persona, options.metadata, options.inputMode);
        try {
          grant = await untilAborted(creating, signal);
        } catch (cause) {
          // The server may still create the session: end it as soon as its id is known.
          if (signal?.aborted) {
            void creating.then(disposeGrant).catch((cleanup: unknown) => {
              this.logger.warn('session.abort_cleanup_failed', { code: errorCode(cleanup) });
            });
          }
          throw cause;
        }
      }
      if (signal?.aborted) throw aborted();
      if (!liveMicrophone(this.devices.getStream(), deviceId)) throw microphoneNotReady();
      active = new PersonaSession(
        grant,
        this.api,
        this.factories,
        this.devices,
        this.clock,
        options.container,
        this.logger,
        options.devices,
        options.inputMode,
      );
    } catch (cause) {
      microphone?.stop();
      if (grant) await disposeGrant(grant);
      throw cause;
    }
    this.logger.info('session.created', { session_id: grant.session_id, provider: grant.provider });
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
      if (signal?.aborted) onAbort();
      else await active.connect();
      if (signal?.aborted) throw aborted();
    } catch (cause) {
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
  private async createCustomerSession(
    createSession: NonNullable<ConnectOptions['createSession']>,
    inputMode?: InputMode,
  ): Promise<SessionGrant> {
    return customerGrant(await createSession({ inputMode }));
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
