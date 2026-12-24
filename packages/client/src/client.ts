import { Api, cameraPolicy, customerGrant, validateCustomerGrant } from './api';
import type { InputMode } from './turn';
import type { CameraPolicy, SessionGrant } from './api';
import type { AdapterFactory } from './adapters/types';
import {
  DeviceManager,
  cameraNotReady,
  liveCamera,
  liveMicrophone,
  microphoneNotReady,
} from './media';
import type { MediaPermissions } from './media';
import { PersonaSession } from './session';
import { browserClock } from './timers';
import type { Clock } from './timers';
import { PersonaError } from './errors';
import { createLogger } from './logger';
import type { Logger } from './logger';
import { defaultAdapterFactories, type ProviderName } from './providers';

const CREATE_TIMEOUT_MS = 30_000;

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
function cameraError(cause: unknown): unknown {
  const browserError = cause instanceof PersonaError ? cause.cause : cause;
  if (browserError instanceof DOMException) {
    switch (browserError.name) {
      case 'NotFoundError':
      case 'OverconstrainedError':
        return new PersonaError(
          'camera_not_found',
          'No matching camera was found.',
          undefined,
          browserError,
        );
      case 'NotReadableError':
        return new PersonaError(
          'camera_in_use',
          'Could not open the camera. Close other apps using it and retry.',
          undefined,
          browserError,
        );
    }
  }
  return cause;
}
/** The validated session id of a supplied grant, or undefined when it is not a valid grant. */
function grantSessionId(grant: unknown): string | undefined {
  try {
    return validateCustomerGrant(grant).session_id;
  } catch {
    return undefined; // connectOnce reports the validation error itself
  }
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
  createSession?: (options: { inputMode?: InputMode }, signal?: AbortSignal) => Promise<unknown>;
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
   * What the app needs from the camera before the session is created (with `createSession`
   * or `persona`): `required` opens the camera together with the microphone, so a refused
   * camera creates no session; `optional` and `off` (default) open nothing. Whether a
   * prepared camera is then used follows the grant's `client_config.camera`.
   */
  camera?: CameraPolicy;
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
/** Browser-only options for {@link PersonaClient.prepareCamera}. */
export interface PrepareCameraOptions {
  /** Camera selected by the user. Omit to reuse the current camera or open the browser default. */
  deviceId?: string;
  /** Cancel the permission wait and release any track that arrives after cancellation. */
  signal?: AbortSignal;
}
/** A connect in flight; `sessionId` is set when it was given a valid grant. */
interface Connecting {
  promise: Promise<PersonaSession>;
  sessionId?: string;
}
/** Creates persona sessions and owns local media devices. */
export class PersonaClient {
  /** Local media device manager, usable before connecting. */
  readonly devices = new DeviceManager();
  /** The connect in flight, shared by duplicate calls. */
  private connecting?: Connecting;
  private microphoneRequest?: AbortController;
  private cameraRequest?: AbortController;
  /**
   * Owner of the prepared microphone and camera: bumped by every pre-flight call and connect.
   * A failed connect releases the devices only while it is still the newest owner, so an
   * aborted connect never stops tracks that a retry has already claimed.
   */
  private mediaClaim = 0;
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
   * Rejects with a `PersonaError` if access is denied, unavailable, or cancelled:
   * `mic_permission_denied`, `mic_not_found`, `mic_in_use`, `media_unsupported`, `aborted`.
   */
  prepareMicrophone(options: PrepareMicrophoneOptions = {}): Promise<void> {
    ++this.mediaClaim;
    return this.openMicrophone(options);
  }
  /**
   * Open a working camera before requesting a session grant, for a persona whose camera is
   * `required` (or `optional` and turned on by the user). This makes no server calls; the
   * client keeps the track for the next connect. Call {@link releaseCamera} if cancelled.
   * Rejects with a `PersonaError`: `camera_permission_denied`, `camera_not_found`,
   * `camera_in_use`, `media_unsupported` or `aborted`.
   */
  prepareCamera(options: PrepareCameraOptions = {}): Promise<void> {
    ++this.mediaClaim;
    return this.openCamera(options);
  }
  /** Cancel a pending camera pre-flight and stop the prepared camera. */
  releaseCamera(): void {
    this.cameraRequest?.abort();
    this.devices.stopCamera();
  }
  private async openCamera({ deviceId, signal }: PrepareCameraOptions = {}): Promise<void> {
    if (signal?.aborted) throw aborted();
    this.cameraRequest?.abort();
    const current = liveCamera(this.devices.getStream());
    if (current && (!deviceId || current.getSettings().deviceId === deviceId)) return;

    const request = new AbortController();
    this.cameraRequest = request;
    const cancel = (): void => {
      request.abort();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const permission = await untilAborted(
        this.devices.requestPermissions(
          { audio: false, video: deviceId ? { deviceId: { exact: deviceId } } : true },
          request.signal,
        ),
        request.signal,
      );
      this.logger.info('media.permission', { audio: permission.audio, video: permission.video });
      if (permission.video === 'denied')
        throw new PersonaError('camera_permission_denied', 'Camera permission denied');
      if (!liveCamera(this.devices.getStream()))
        throw new PersonaError('camera_not_found', 'No working camera was found.');
    } catch (cause) {
      throw cameraError(cause);
    } finally {
      if (this.cameraRequest === request) this.cameraRequest = undefined;
      signal?.removeEventListener('abort', cancel);
    }
  }
  private async openMicrophone({ deviceId, signal }: PrepareMicrophoneOptions = {}): Promise<void> {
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
   * the session after browser pre-flight (microphone, and the camera when `camera` is
   * `required`). With a supplied grant, call `prepareMicrophone` (and `prepareCamera` when the
   * grant's camera is `required`) before fetching it. A grant that cannot be used (no ready
   * microphone, required camera missing, aborted) is ended with its own token and the devices
   * this connect prepared are released. Aborting `signal` rejects with code `aborted` and ends
   * any session already created.
   *
   * One connect at a time: a call without a grant, or with the same grant (same session id),
   * made while another is in flight returns that same promise (its options are ignored), so a
   * double click never opens two microphones or sessions. A different grant arriving meanwhile
   * is rejected with `connect_in_progress` and ended, so it never stays allocated.
   */
  connect(options: ConnectOptions): Promise<PersonaSession> {
    const inFlight = this.connecting;
    if (inFlight) return this.joinConnect(inFlight, options.grant);
    const pending = this.connectOnce(options);
    const entry: Connecting = { promise: pending, sessionId: grantSessionId(options.grant) };
    const release = (): void => {
      if (this.connecting === entry) this.connecting = undefined;
    };
    this.connecting = entry;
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
  /** A connect arriving while another is in flight: share it, or refuse and end its grant. */
  private joinConnect(inFlight: Connecting, raw: unknown): Promise<PersonaSession> {
    if (raw === undefined) return inFlight.promise;
    let grant: SessionGrant;
    try {
      grant = validateCustomerGrant(raw);
    } catch (cause) {
      return Promise.reject(cause instanceof Error ? cause : new Error('Invalid grant'));
    }
    if (grant.session_id === inFlight.sessionId) return inFlight.promise;
    this.logger.warn('session.connect_in_progress', { session_id: grant.session_id });
    void this.disposeGrant(grant);
    return Promise.reject(
      new PersonaError(
        'connect_in_progress',
        'Another connection is in progress; this session was ended.',
      ),
    );
  }
  /** End a grant that will not be used, with its own capability; failures are logged. */
  private async disposeGrant(unused: SessionGrant): Promise<void> {
    await this.api
      .end(unused.session_id, unused.client_token, this.clock)
      .catch((cleanup: unknown) => {
        this.logger.warn('session.abort_cleanup_failed', { code: errorCode(cleanup) });
      });
  }
  /** Stop the prepared devices, unless a newer pre-flight or connect has claimed them. */
  private releaseClaimed(claim: number): void {
    if (this.mediaClaim !== claim) return;
    this.microphoneRequest?.abort();
    this.cameraRequest?.abort();
    this.devices
      .getStream()
      ?.getAudioTracks()
      .forEach((track) => {
        track.stop();
      });
    this.devices.stopCamera();
  }
  private async connectOnce(options: ConnectOptions): Promise<PersonaSession> {
    const { signal } = options;
    const claim = ++this.mediaClaim;
    let grant: SessionGrant | undefined;
    let active: PersonaSession;
    try {
      // Inside the cleanup boundary: an unusable grant still releases the prepared devices.
      if (options.grant !== undefined) grant = validateCustomerGrant(options.grant);
      if (signal?.aborted) throw aborted();
      const deviceId = options.devices?.mic;
      if (!grant) {
        await this.openMicrophone({ deviceId, signal });
        if (options.camera === 'required')
          await this.openCamera({ deviceId: options.devices?.camera, signal });
      }
      if (signal?.aborted) throw aborted();
      if (!liveMicrophone(this.devices.getStream(), deviceId)) throw microphoneNotReady();

      if (!grant) {
        grant = await this.createGrant(options);
      }
      if (signal?.aborted) throw aborted();
      if (!liveMicrophone(this.devices.getStream(), deviceId)) throw microphoneNotReady();
      const camera = cameraPolicy(grant);
      // An attempt without a camera never keeps one open, let alone sends it.
      if (camera === 'off') this.devices.stopCamera();
      const cameraReady = camera !== 'off' && liveCamera(this.devices.getStream()) !== undefined;
      if (camera === 'required' && !cameraReady) throw cameraNotReady();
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
        cameraReady,
      );
    } catch (cause) {
      this.releaseClaimed(claim);
      if (grant) await this.disposeGrant(grant);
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
  private async createGrant(options: ConnectOptions): Promise<SessionGrant> {
    const controller = new AbortController();
    const cancel = (): void => {
      controller.abort();
    };
    options.signal?.addEventListener('abort', cancel, { once: true });
    const timer = this.clock.setTimeout(cancel, CREATE_TIMEOUT_MS);
    try {
      const signal = controller.signal;
      const creating = options.createSession
        ? Promise.resolve(options.createSession({ inputMode: options.inputMode }, signal)).then(
            customerGrant,
          )
        : this.api.create(options.persona, options.metadata, options.inputMode, signal);
      try {
        return await untilAborted(creating, signal);
      } catch (cause) {
        if (signal.aborted) {
          void creating
            .then((late) => this.disposeGrant(late))
            .catch((cleanup: unknown) => {
              this.logger.warn('session.abort_cleanup_failed', { code: errorCode(cleanup) });
            });
        }
        if (signal.aborted && !options.signal?.aborted)
          throw new PersonaError('connect_timeout', 'Session creation timed out');
        throw cause;
      }
    } finally {
      this.clock.clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
    }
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
