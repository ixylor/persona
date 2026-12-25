'use client';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  PersonaClient,
  PersonaError,
  type BrainMode,
  type CameraPolicy,
  type PersonaClientOptions,
  type PrepareCameraOptions,
  type PrepareMicrophoneOptions,
  type PersonaSession,
  type SessionState,
  type TranscriptEvent,
  type SessionEvents,
  type MediaPermissions,
  type IdleEvent,
  type EndingSoonEvent,
  type NetworkEvent,
  type InputMode,
  type ProviderName,
  type TurnEvent,
} from '@ixylor/persona';

type Provider = ProviderName;
type Failover = SessionEvents['failover'];
type Speaking = SessionEvents['speaking'];
type Listener<T> = (value: T) => void;
/** Run an application callback; its error is reported but never interrupts the session. */
function callObserver<T>(callback: Listener<T> | undefined, value: T): void {
  try {
    callback?.(value);
  } catch (cause) {
    console.error('Persona callback failed', cause);
  }
}
/** Read again after an `await`, when the signal may have been aborted meanwhile. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}
/** Session options known before connecting. */
export interface ConnectOptions {
  /** Grant fetched after calling `prepareMicrophone`. */
  grant?: unknown;
  /** Request a customer grant after microphone pre-flight. Return the fetch Response or decoded JSON. */
  createSession?: (options: { inputMode?: InputMode }, signal?: AbortSignal) => Promise<unknown>;
  /** Input mode from the first moment (a push-to-talk mic never opens before a hold). */
  inputMode?: InputMode;
  /** Devices chosen before connecting; empty ids mean the browser default. */
  devices?: { mic?: string; camera?: string; speaker?: string };
  /**
   * What the app needs from the camera before the session is created: `required` asks for
   * the camera together with the microphone (a refusal creates no session); `optional` uses
   * a camera the user already turned on; `off` (default) never asks.
   */
  camera?: CameraPolicy;
}
type SessionConnectOptions = ConnectOptions & {
  persona?: string;
  metadata?: Record<string, unknown>;
  container?: HTMLElement;
};
/** Drop empty device ids (the "Default" choice). */
function chosenDevices(devices: ConnectOptions['devices']): ConnectOptions['devices'] {
  if (!devices) return undefined;
  const entries = Object.entries(devices).filter(([, id]) => Boolean(id));
  return entries.length ? Object.fromEntries(entries) : undefined;
}
interface ContextValue {
  client: PersonaClient;
  session: PersonaSession | null;
  state: SessionState;
  provider: Provider | null;
  error: PersonaError | null;
  transcript: TranscriptEvent[];
  speaking: boolean;
  failover: Failover | null;
  startedAt: number | null;
  endedAt: number | null;
  usedProviders: Provider[];
  brainMode: BrainMode | null;
  connect: (
    persona?: string | SessionConnectOptions,
    metadata?: Record<string, unknown>,
    container?: HTMLElement,
    options?: ConnectOptions,
  ) => Promise<void>;
  end: () => Promise<void>;
  switchProvider: (target?: Provider) => Promise<void>;
  say: (text: string) => Promise<boolean>;
  onStateChange: (listener: Listener<SessionState>) => () => void;
  onTranscript: (listener: Listener<TranscriptEvent>) => () => void;
  onFailover: (listener: Listener<Failover>) => () => void;
  onSpeaking: (listener: Listener<Speaking>) => () => void;
  onIdle: (listener: Listener<IdleEvent>) => () => void;
  onNetwork: (listener: Listener<NetworkEvent>) => () => void;
  onEndingSoon: (listener: Listener<EndingSoonEvent>) => () => void;
  onError: (listener: Listener<PersonaError>) => () => void;
}
const Context = createContext<ContextValue | null>(null);
function useValue(): ContextValue {
  const value = useContext(Context);
  if (!value) throw new Error('PersonaProvider is required');
  return value;
}

/**
 * `headers` and `fetch` that read the newest `clientOptions` when a request is sent (never
 * during render), so the client can outlive re-renders that pass a new options object.
 */
function latestRequestOptions(latest: {
  readonly current: Partial<PersonaClientOptions> | undefined;
}): Pick<PersonaClientOptions, 'headers' | 'fetch'> {
  return {
    headers: () => latest.current?.headers?.() ?? {},
    fetch: (input, init) => {
      const custom = latest.current?.fetch;
      return custom ? custom(input, init) : globalThis.fetch(input, init);
    },
  };
}

/** Owns the PersonaClient and publishes its active session to child hooks. */
export function PersonaProvider({
  children,
  baseUrl = '/persona',
  clientOptions,
  client,
  debug,
}: {
  children: ReactNode;
  baseUrl?: string;
  clientOptions?: Partial<PersonaClientOptions>;
  client?: PersonaClient;
  debug?: boolean;
}): ReactNode {
  // Inline `clientOptions={{ headers: ... }}` is a new object every render. Rebuilding the
  // client for it would end the live call, so the client is built once per client/baseUrl/
  // debug, and `headers`/`fetch` are read from the latest props at request time.
  const latestOptions = useRef(clientOptions);
  useEffect(() => {
    latestOptions.current = clientOptions;
  });
  const owned = useMemo(
    () =>
      client ??
      new PersonaClient({
        baseUrl,
        debug,
        ...clientOptions,
        // The ref is only read inside headers()/fetch(), which run when a request is sent,
        // never during render; the rule cannot see that across the helper.
        // eslint-disable-next-line react-hooks/refs
        ...latestRequestOptions(latestOptions),
      }),
    // clientOptions is deliberately excluded: see above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, baseUrl, debug],
  );
  const [session, setSession] = useState<PersonaSession | null>(null);
  const current = useRef<PersonaSession | null>(null);
  /** Cancels the connect in progress (unmount or end before the session is returned). */
  const connecting = useRef<AbortController | null>(null);
  const [state, setState] = useState<SessionState>('idle');
  const [provider, setProvider] = useState<Provider | null>(null);
  const [error, setError] = useState<PersonaError | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEvent[]>([]);
  const [speaking, setSpeaking] = useState(false);
  const [failover, setFailover] = useState<Failover | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [endedAt, setEndedAt] = useState<number | null>(null);
  const [usedProviders, setUsedProviders] = useState<Provider[]>([]);
  const [brainMode, setBrainMode] = useState<BrainMode | null>(null);
  const listeners = useRef({
    state: new Set<Listener<SessionState>>(),
    transcript: new Set<Listener<TranscriptEvent>>(),
    failover: new Set<Listener<Failover>>(),
    speaking: new Set<Listener<Speaking>>(),
    idle: new Set<Listener<IdleEvent>>(),
    network: new Set<Listener<NetworkEvent>>(),
    endingSoon: new Set<Listener<EndingSoonEvent>>(),
    error: new Set<Listener<PersonaError>>(),
  });
  /** Last state reported to `onStateChange` listeners: each change is reported once. */
  const reportedState = useRef<SessionState>('idle');
  const emitState = useCallback((next: SessionState) => {
    setState(next);
    if (reportedState.current === next) return;
    reportedState.current = next;
    listeners.current.state.forEach((fn) => callObserver(fn, next));
  }, []);
  const connect = useCallback(
    async (
      personaOrOptions?: string | SessionConnectOptions,
      metadata?: Record<string, unknown>,
      container?: HTMLElement,
      options: ConnectOptions = {},
    ) => {
      const settings =
        typeof personaOrOptions === 'object'
          ? personaOrOptions
          : { ...options, persona: personaOrOptions, metadata, container };
      const previous = current.current;
      current.current = null;
      setSession(null);
      setError(null);
      setTranscript([]);
      setSpeaking(false);
      setFailover(null);
      setUsedProviders([]);
      setEndedAt(null);
      setProvider(null);
      setBrainMode(null);
      setStartedAt(Date.now());
      connecting.current?.abort();
      const controller = new AbortController();
      connecting.current = controller;
      const hasSession = (): boolean => current.current !== null;
      /** True while `next` is this provider's current session (not replaced or cancelled). */
      const isCurrent = (next: PersonaSession): boolean =>
        current.current === next && !controller.signal.aborted;
      /** Errors this session already reported through its own `error` event. */
      const reported = new Set<PersonaError>();
      /**
       * Subscribe to a session as soon as it exists, before its provider starts, so the
       * initial failover, early captions and provider events reach the app's callbacks.
       */
      const attach = (next: PersonaSession): void => {
        current.current = next;
        setSession(next);
        setProvider(next.getActiveProvider());
        setUsedProviders([next.getActiveProvider()]);
        setBrainMode(next.getBrainMode());
        next.on('state', (value) => {
          if (!isCurrent(next)) return;
          emitState(value);
          if (value === 'failing_over')
            setFailover({
              from: next.getActiveProvider(),
              // The server's preference order, never a guess between two providers.
              to: next.getRemainingProviders()[0] ?? '',
              reason: 'provider failure',
              manual: false,
            });
          if (value === 'live') setFailover(null);
          if (value === 'ended') setEndedAt(Date.now());
        });
        next.on('provider', (value) => {
          if (!isCurrent(next)) return;
          setProvider(value);
          setUsedProviders((old) => (old.includes(value) ? old : [...old, value]));
        });
        next.on('transcript', (value) => {
          if (!isCurrent(next)) return;
          setTranscript(next.getTranscript());
          listeners.current.transcript.forEach((fn) => callObserver(fn, value));
        });
        next.on('speaking', (value) => {
          if (!isCurrent(next)) return;
          if (value.role === 'assistant') setSpeaking(value.speaking);
          listeners.current.speaking.forEach((fn) => callObserver(fn, value));
        });
        next.on('idle', (value) => {
          if (!isCurrent(next)) return;
          listeners.current.idle.forEach((fn) => callObserver(fn, value));
        });
        next.on('network', (value) => {
          if (!isCurrent(next)) return;
          listeners.current.network.forEach((fn) => callObserver(fn, value));
        });
        next.on('ending_soon', (value) => {
          if (!isCurrent(next)) return;
          listeners.current.endingSoon.forEach((fn) => callObserver(fn, value));
        });
        next.on('failover', (value) => {
          if (!isCurrent(next)) return;
          setFailover(value);
          setBrainMode(next.getBrainMode());
          listeners.current.failover.forEach((fn) => callObserver(fn, value));
        });
        next.on('error', (value) => {
          if (!isCurrent(next)) return;
          reported.add(value);
          setError(value);
          listeners.current.error.forEach((fn) => callObserver(fn, value));
        });
      };
      try {
        const ending = previous?.end().catch(() => {
          console.warn('Could not confirm the previous persona session ended');
        });
        emitState(settings.grant === undefined ? 'requesting_permissions' : 'connecting');
        await ending;
        if (isAborted(controller.signal)) return;
        const devices = chosenDevices(settings.devices);
        if (settings.grant === undefined) {
          await owned.prepareMicrophone({ deviceId: devices?.mic, signal: controller.signal });
          if (settings.camera === 'required')
            await owned.prepareCamera({ deviceId: devices?.camera, signal: controller.signal });
        }
        if (isAborted(controller.signal)) return;
        emitState('connecting');
        const next = await owned.connect({
          persona: settings.persona,
          metadata: settings.metadata,
          container: settings.container,
          grant: settings.grant,
          createSession: settings.createSession,
          signal: controller.signal,
          inputMode: settings.inputMode,
          devices,
          camera: settings.camera,
          onSession: attach,
        });
        if (isAborted(controller.signal)) return;
        setTranscript(next.getTranscript());
        // The session failed during startup without reporting an error event itself.
        if (next.getState() === 'error' && reported.size === 0)
          setError(
            new PersonaError('connect_error', 'Could not connect', next.getActiveProvider()),
          );
        emitState(next.getState());
      } catch (cause) {
        if (controller.signal.aborted) {
          // Cancelled by end() or unmount (not an error); a newer connect owns the state.
          if (connecting.current === controller) emitState('ended');
          return;
        }
        if (connecting.current === controller && !hasSession()) owned.devices.stop();
        const failure =
          cause instanceof PersonaError
            ? cause
            : new PersonaError('connect_error', 'Could not connect', undefined, cause);
        setError(failure);
        // Already delivered through the session's own `error` event: do not repeat it.
        if (!reported.has(failure))
          listeners.current.error.forEach((fn) => callObserver(fn, failure));
        emitState('error');
      } finally {
        if (connecting.current === controller) connecting.current = null;
      }
    },
    [owned, emitState],
  );
  const end = useCallback(async () => {
    const pending = connecting.current;
    pending?.abort();
    const active = current.current;
    if (active) await active.end();
    else {
      owned.releaseMicrophone();
      owned.releaseCamera();
      if (pending) emitState('ended');
    }
  }, [owned, emitState]);
  const switchProvider = useCallback(async (target?: Provider) => {
    await current.current?.switchProvider(target);
  }, []);
  const say = useCallback(async (text: string) => (await current.current?.say(text)) ?? false, []);
  useEffect(
    () => () => {
      connecting.current?.abort();
      const active = current.current;
      if (active) {
        void active.end().catch(() => console.warn('Could not confirm the persona session ended'));
      } else {
        owned.devices.stop();
      }
    },
    [owned],
  );
  const subscribe = useCallback(<T,>(set: Set<Listener<T>>, fn: Listener<T>) => {
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }, []);
  const value: ContextValue = {
    client: owned,
    session,
    state,
    provider,
    error,
    transcript,
    speaking,
    failover,
    startedAt,
    endedAt,
    usedProviders,
    brainMode,
    connect,
    end,
    switchProvider,
    say,
    onStateChange: (fn) => subscribe(listeners.current.state, fn),
    onTranscript: (fn) => subscribe(listeners.current.transcript, fn),
    onFailover: (fn) => subscribe(listeners.current.failover, fn),
    onSpeaking: (fn) => subscribe(listeners.current.speaking, fn),
    onIdle: (fn) => subscribe(listeners.current.idle, fn),
    onNetwork: (fn) => subscribe(listeners.current.network, fn),
    onEndingSoon: (fn) => subscribe(listeners.current.endingSoon, fn),
    onError: (fn) => subscribe(listeners.current.error, fn),
  };
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** Returns session state and controls, plus event subscriptions. */
export function usePersonaSession() {
  const {
    client,
    session,
    state,
    provider,
    error,
    speaking,
    failover,
    startedAt,
    endedAt,
    usedProviders,
    brainMode,
    connect,
    end,
    switchProvider,
    say,
    onStateChange,
    onTranscript,
    onFailover,
    onSpeaking,
    onIdle,
    onNetwork,
    onEndingSoon,
    onError,
  } = useValue();
  /** Prepare the microphone before fetching a grant in a custom UI. */
  const prepareMicrophone = useCallback(
    (options?: PrepareMicrophoneOptions) => client.prepareMicrophone(options),
    [client],
  );
  /** Release the prepared microphone if the user cancels before connecting. */
  const releaseMicrophone = useCallback(() => client.releaseMicrophone(), [client]);
  /** Prepare the camera before fetching a grant whose camera is required (or optional and on). */
  const prepareCamera = useCallback(
    (options?: PrepareCameraOptions) => client.prepareCamera(options),
    [client],
  );
  /** Release the prepared camera if the user cancels or turns it off before connecting. */
  const releaseCamera = useCallback(() => client.releaseCamera(), [client]);
  return {
    session,
    sessionId: session?.id ?? null,
    state,
    provider,
    error,
    speaking,
    failover,
    startedAt,
    endedAt,
    usedProviders,
    /** Brain of the current attempt (`sdk` or `provider`); null before a session exists. */
    brainMode,
    prepareMicrophone,
    releaseMicrophone,
    prepareCamera,
    releaseCamera,
    connect,
    end,
    switchProvider,
    /** Have the avatar say exactly these words; false when no call is running or it could not. */
    say,
    onStateChange,
    onTranscript,
    onFailover,
    onSpeaking,
    /** Nobody has spoken for a while, somebody did again, or the call was ended for it. */
    onIdle,
    onNetwork,
    onEndingSoon,
    onError,
  };
}
/** Returns the ordered transcript, including live partials. */
export function useTranscript(): TranscriptEvent[] {
  return useValue().transcript;
}
/** Requests and reports microphone and camera permissions. */
export function useMediaPermissions() {
  const { client } = useValue();
  const [permissions, setPermissions] = useState<MediaPermissions>({
    audio: 'prompt',
    video: 'prompt',
  });
  const request = useCallback(
    async (options: { audio: boolean; video: boolean }) => {
      const result = await client.requestPermissions(options);
      setPermissions((old) => ({
        audio: options.audio ? result.audio : old.audio,
        video: options.video ? result.video : old.video,
      }));
      return result;
    },
    [client],
  );
  return { permissions, request };
}
/** Lists local devices and applies selections to the active session. */
export function useDevices() {
  const { client, session, state } = useValue();
  const [all, setAll] = useState<MediaDeviceInfo[]>([]);
  const [mic, setMic] = useState('');
  const [camera, setCamera] = useState('');
  const [speaker, setSpeaker] = useState('');
  const [permission, setPermission] = useState<MediaPermissions>({
    audio: 'prompt',
    video: 'prompt',
  });
  const refresh = useCallback(() => {
    void client
      .listDevices()
      .then(setAll)
      .catch(() => setAll([]));
  }, [client]);
  useEffect(() => {
    // Again when the state changes: browsers name the devices only once permission is given.
    refresh();
    return client.onDeviceChange(refresh);
  }, [client, refresh, state]);
  return {
    microphones: all.filter((item) => item.kind === 'audioinput'),
    cameras: all.filter((item) => item.kind === 'videoinput'),
    speakers: all.filter((item) => item.kind === 'audiooutput'),
    selected: { mic, camera, speaker },
    permission,
    /** Read the devices again, e.g. after permission was given. */
    refresh,
    requestPermissions: async (options: { audio: boolean; video: boolean }) => {
      const result = await client.requestPermissions(options);
      setPermission(result);
      refresh();
      return result;
    },
    setMic: async (id: string) => {
      setMic(id);
      if (session) await session.setMicDevice(id);
      else client.releaseMicrophone();
    },
    setCamera: async (id: string) => {
      setCamera(id);
      await session?.setCameraDevice(id);
    },
    setSpeaker: async (id: string) => {
      setSpeaker(id);
      await session?.setSpeakerDevice(id);
    },
  };
}
/** What started the current hold; each trigger releases only its own hold. */
type HoldTrigger = 'key' | 'pointer' | 'touch' | 'button-key' | 'click' | 'manual';
/** How long the "nothing heard" notice stays up after an empty hold. */
const MISSED_NOTICE_MS = 1500;
/**
 * Controls that Space activates natively (other than the talk button): Space there belongs to
 * the control, not to push to talk.
 */
function isOtherControl(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    !target.closest('[data-psdk-talk]') &&
    (['BUTTON', 'A', 'SUMMARY'].includes(target.tagName) ||
      ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'option'].includes(
        target.getAttribute('role') ?? '',
      ))
  );
}
function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
      target.getAttribute('role') === 'textbox')
  );
}
/**
 * Push to talk by Space (key down/up), press-and-hold on the talk button, or tap-to-toggle on
 * touch. Each trigger releases only its own hold, a second trigger during a hold is ignored,
 * key repeat and typing targets are ignored, and leaving the window or tab releases the hold.
 * Escape cancels the current hold (nothing is sent). `turn` is the session's latest
 * push-to-talk turn event; `missed` is true briefly after a hold in which nothing was heard;
 * `available` is false while the session cannot take a hold yet (avatar still greeting).
 */
export function usePushToTalk({
  key = 'Space',
  enabled = true,
}: { key?: string; enabled?: boolean } = {}) {
  const { session } = useValue();
  const [pressed, setPressed] = useState(false);
  /** Latest turn event, tagged with its session so a new session starts with none. */
  const [latest, setLatest] = useState<{ from: PersonaSession; event: TurnEvent } | null>(null);
  const turn = latest && latest.from === session ? latest.event : null;
  const [missed, setMissed] = useState(false);
  /** Push-to-talk availability of one session (`talk` events), tagged like `latest`. */
  const [talk, setTalk] = useState<{ from: PersonaSession; available: boolean } | null>(null);
  const available = talk && talk.from === session ? talk.available : (session?.canTalk ?? true);
  const owner = useRef<HoldTrigger | null>(null);
  const start = useCallback(
    (trigger: HoldTrigger) => {
      if (owner.current || !session || !session.canTalk) return false;
      const state = session.getState();
      if (state !== 'live' && state !== 'needs_user_gesture') return false;
      if (!session.pushToTalk(true)) return false;
      owner.current = trigger;
      setPressed(true);
      return true;
    },
    [session],
  );
  /** Release the hold if `trigger` owns it; without a trigger, release any hold. */
  const stop = useCallback(
    (trigger?: HoldTrigger) => {
      if (!owner.current || (trigger && owner.current !== trigger)) return;
      owner.current = null;
      setPressed(false);
      session?.pushToTalk(false);
    },
    [session],
  );
  /** Cancel any hold: the mic closes and the buffered words are discarded. */
  const cancel = useCallback(() => {
    const discarded = session?.cancelTalk() ?? false;
    if (!owner.current) return discarded;
    owner.current = null;
    setPressed(false);
    return true;
  }, [session]);
  useEffect(() => {
    if (!session) return;
    return session.on('talk', (event) => {
      setTalk({ from: session, available: event.available });
    });
  }, [session]);
  useEffect(() => {
    if (!session) return;
    let timer: number | undefined;
    const off = session.on('turn', (event) => {
      setLatest({ from: session, event });
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      setMissed(event.state === 'empty');
      if (event.state === 'empty')
        timer = window.setTimeout(() => {
          setMissed(false);
        }, MISSED_NOTICE_MS);
    });
    return () => {
      off();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [session]);
  useEffect(() => {
    if (!enabled) return;
    const down = (event: KeyboardEvent) => {
      if (event.code === 'Escape' && cancel()) {
        event.preventDefault();
        return;
      }
      if (event.code !== key || event.repeat) return;
      if (isTypingTarget(event.target) || isOtherControl(event.target)) return;
      if (start('key')) event.preventDefault();
    };
    const up = (event: KeyboardEvent) => {
      // Enter held on the talk button ends wherever focus went meanwhile.
      if (event.code === 'Enter' || event.code === 'NumpadEnter') stop('button-key');
      if (event.code !== key || owner.current !== 'key') return;
      event.preventDefault();
      stop('key');
    };
    const pointerUp = () => stop('pointer');
    const leave = () => stop();
    const visibility = () => {
      if (document.visibilityState === 'hidden') stop();
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('pointerup', pointerUp);
    window.addEventListener('pointercancel', pointerUp);
    window.addEventListener('blur', leave);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('pointerup', pointerUp);
      window.removeEventListener('pointercancel', pointerUp);
      window.removeEventListener('blur', leave);
      document.removeEventListener('visibilitychange', visibility);
      stop();
    };
  }, [key, enabled, start, stop, cancel]);
  return {
    pressed,
    turn,
    missed,
    available,
    press: () => {
      start('manual');
    },
    release: () => stop('manual'),
    cancel,
    buttonProps: {
      'aria-pressed': pressed,
      'data-psdk-talk': '',
      /** Activation without a pointer or key events (assistive technology): toggle a hold. */
      onClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
        if (event.detail !== 0) return;
        if (owner.current === 'click') stop('click');
        else start('click');
      },
      onBlur: () => {
        stop('button-key');
      },
      onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
        if (event.pointerType !== 'touch') start('pointer');
        else if (owner.current === 'touch') stop('touch');
        else start('touch');
      },
      onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => {
        event.preventDefault();
      },
      onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
        if ((event.code === 'Enter' || event.code === 'NumpadEnter') && !event.repeat)
          start('button-key');
      },
      onKeyUp: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
        if (event.code === 'Enter' || event.code === 'NumpadEnter') stop('button-key');
      },
    },
  };
}

/** End-user wording for common error codes; the raw code stays in `data-code`. */
const ERROR_TEXT: Record<string, string> = {
  mic_permission_denied: 'Microphone permission denied.',
  mic_not_found: 'No microphone was found. Connect one and retry.',
  mic_in_use: 'The microphone is in use. Close other apps using it and retry.',
  media_unsupported:
    'Microphone and camera access require HTTPS or localhost in a supported browser.',
  microphone_not_ready: 'The microphone is no longer ready. Retry to allow access.',
  camera_permission_denied: 'Camera permission denied.',
  camera_not_found: 'No camera was found. Connect one and retry.',
  camera_in_use: 'The camera is in use. Close other apps using it and retry.',
  camera_not_ready: 'This conversation needs your camera. Retry to allow access.',
  connect_in_progress: 'Another session is still starting. Wait for it, then retry.',
  network_error: 'Could not reach the server. Check your connection and retry.',
  unauthorized: 'You are not allowed to start a session.',
  budget_exceeded: 'All avatar sessions are busy right now. Please try again in a minute.',
  user_session_limit: 'You already have a session open. End it before starting another.',
  server_not_started: 'The avatar service is not ready yet. Please try again shortly.',
};
function readableError(error: PersonaError | null): string {
  if (!error) return '';
  return ERROR_TEXT[error.code] ?? error.message;
}

/** Accessible default room with startup, live, failover, and ended views. */
export function PersonaRoom({
  persona,
  createSession,
  metadata,
  onEnd,
  onError,
  onTranscript,
  onFailover,
  onStateChange,
  onSpeaking,
  onIdle,
  onNetwork,
  onEndingSoon,
  onInterrupt,
  className = '',
  labels = {},
  showTranscript = true,
  showProviderSwitch = true,
  showInterrupt = true,
  initialInputMode,
  camera: cameraNeed = 'off',
}: {
  persona?: string;
  /** Request a customer grant on Start. Return the fetch Response or decoded JSON. */
  createSession?: ConnectOptions['createSession'];
  metadata?: Record<string, unknown>;
  onEnd?: () => void;
  onError?: (error: PersonaError) => void;
  onTranscript?: (event: TranscriptEvent) => void;
  onFailover?: (event: Failover) => void;
  onStateChange?: (state: SessionState) => void;
  onSpeaking?: (event: Speaking) => void;
  /** Idle detection, when the persona has it switched on; use it with the hook's `say`. */
  onIdle?: (event: IdleEvent) => void;
  onNetwork?: (event: NetworkEvent) => void;
  onEndingSoon?: (event: EndingSoonEvent) => void;
  onInterrupt?: () => void;
  className?: string;
  labels?: Record<string, string>;
  showTranscript?: boolean;
  showProviderSwitch?: boolean;
  showInterrupt?: boolean;
  /** Input mode to apply when live; omitted, the room follows the session (persona config). */
  initialInputMode?: InputMode;
  /**
   * Camera use, matching the persona's server camera policy: `off` (default) shows no camera
   * controls and never asks for it; `optional` lets the user turn it on before or during the
   * call; `required` asks for the camera with the microphone on Start, before any session is
   * created.
   */
  camera?: CameraPolicy;
}) {
  const room = useValue();
  const { session, state, provider, error, speaking, failover, startedAt, endedAt, usedProviders } =
    room;
  const turns = useTranscript();
  const devices = useDevices();
  const [mode, setMode] = useState<InputMode>(initialInputMode ?? 'hands_free');
  /** The mode the user (or `initialInputMode`) asked for; unset, the session's own mode wins. */
  const chosenMode = useRef<InputMode | undefined>(initialInputMode);
  const ptt = usePushToTalk({ enabled: mode === 'push_to_talk' });
  const talkWaitId = useId();
  /** Mic toggle of one session; a new session starts with the mic on (as the core does). */
  const [micChoice, setMicChoice] = useState<{ from: PersonaSession | null; on: boolean }>({
    from: null,
    on: true,
  });
  const mic = micChoice.from === session ? micChoice.on : true;
  const prejoin = state === 'idle' || state === 'ended' || state === 'error';
  /** The session whose camera the controls drive; none before joining. */
  const cameraOwner = prejoin ? null : session;
  /** Camera toggle of one owner (none = pre-join); otherwise the session's own camera state. */
  const [cameraChoice, setCameraChoice] = useState<{ from: PersonaSession | null; on: boolean }>({
    from: null,
    on: false,
  });
  const camera =
    cameraChoice.from === cameraOwner ? cameraChoice.on : (cameraOwner?.isCameraEnabled() ?? false);
  const [previewVersion, refreshPreview] = useState(0);
  const cameraAction = useRef(0);
  const [sharing, setSharing] = useState<{ from: PersonaSession; shared: boolean } | null>(null);
  const shared = sharing?.from === session ? sharing.shared : session?.isCameraShared();
  useEffect(
    () => session?.onCameraSharing((shared) => setSharing({ from: session, shared })),
    [session],
  );
  const cameraControls =
    cameraNeed !== 'off' && (!cameraOwner || cameraOwner.getCameraPolicy() !== 'off');
  const [collapsed, setCollapsed] = useState(false);
  /** Clock tick while connecting; elapsed is derived, so a new session starts at 0s. */
  const [now, setNow] = useState(() => Date.now());
  const elapsed = startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
  const primaryButton = useRef<HTMLButtonElement>(null);
  const endButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLElement>(null);
  /** Whether keyboard/pointer focus was in this room (kept when the focused control unmounts). */
  const hadFocus = useRef(false);
  /** Whether this call was live before, so "connecting" now means a provider switch. */
  const wasLive = useRef(false);
  /** The call whose End was pressed; pressing it again changes nothing. */
  const ending = useRef(false);
  const [localError, setLocalError] = useState('');
  /** Stream measured by the pre-join level meter, set by Test microphone. */
  const [meterStream, setMeterStream] = useState<MediaStream | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const video = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const endOfTranscript = useRef<HTMLDivElement>(null);
  useEffect(() => room.onTranscript((value) => onTranscript?.(value)), [room, onTranscript]);
  useEffect(() => room.onFailover((value) => onFailover?.(value)), [room, onFailover]);
  useEffect(() => room.onStateChange((value) => onStateChange?.(value)), [room, onStateChange]);
  useEffect(() => room.onSpeaking((value) => onSpeaking?.(value)), [room, onSpeaking]);
  useEffect(() => room.onIdle((value) => onIdle?.(value)), [room, onIdle]);
  useEffect(() => room.onNetwork((value) => onNetwork?.(value)), [room, onNetwork]);
  useEffect(() => room.onEndingSoon((value) => onEndingSoon?.(value)), [room, onEndingSoon]);
  const [connection, setConnection] = useState<{
    from: PersonaSession;
    event: NetworkEvent;
  } | null>(null);
  const [endingSoon, setEndingSoon] = useState<PersonaSession | null>(null);
  const network = connection?.from === session ? connection.event : undefined;
  const networkNotice = {
    weak: labels.networkWeak ?? 'Weak connection.',
    lost: labels.networkLost ?? 'Connection lost.',
    rejoining: labels.networkRejoining ?? 'Rejoining…',
    back: '',
  };
  useEffect(
    () => session?.on('network', (event) => setConnection({ from: session, event })),
    [session],
  );
  useEffect(() => session?.on('ending_soon', () => setEndingSoon(session)), [session]);
  /** Latest idle event, tagged with its session so a new session starts with none. */
  const [quiet, setQuiet] = useState<{ from: PersonaSession; event: IdleEvent } | null>(null);
  const idle = quiet && quiet.from === session ? quiet.event : undefined;
  useEffect(() => session?.on('idle', (event) => setQuiet({ from: session, event })), [session]);
  useEffect(() => room.onError((value) => onError?.(value)), [room, onError]);
  useEffect(() => {
    if (!startedAt || state === 'ended' || state === 'idle') return;
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [startedAt, state]);
  useEffect(() => {
    // When the focused control disappears on a state change (Start → End → Start again),
    // move focus to the room's next main control so keyboard users are not dropped to <body>.
    const active = document.activeElement;
    const lost = !active || active === document.body;
    // With push to talk, Space talks. On a focused button it would press that button instead,
    // and End would hang up on the first word. Read the mode from the session before the
    // room has copied it into its own state.
    if (state === 'live' || state === 'needs_user_gesture') wasLive.current = true;
    else if (state !== 'connecting' && state !== 'failing_over') wasLive.current = false;
    if (
      (chosenMode.current ?? session?.getInputMode() ?? mode) === 'push_to_talk' &&
      (endButton.current || (cancelButton.current && wasLive.current))
    ) {
      if (hadFocus.current && (lost || active === endButton.current)) root.current?.focus();
      return;
    }
    if (!hadFocus.current || !lost) return;
    (endButton.current ?? cancelButton.current ?? primaryButton.current)?.focus();
  }, [state, mode, session]);
  useEffect(() => {
    if (!collapsed && typeof endOfTranscript.current?.scrollIntoView === 'function')
      endOfTranscript.current.scrollIntoView({ block: 'nearest' });
  }, [turns, collapsed]);
  useEffect(() => {
    const element = preview.current;
    if (!element) return;
    // The preview shows clones of the camera tracks; each clone is stopped with this view.
    const stream = camera ? room.client.getPreviewStream() : undefined;
    element.srcObject = stream ?? null;
    return () => {
      stream?.getTracks().forEach((track) => {
        track.stop();
      });
      if (element.srcObject === stream) element.srcObject = null;
    };
  }, [camera, room.client, session, previewVersion]);
  useEffect(() => {
    // Every pre-join screen (first start, retry after an error, start again) has a meter.
    if (!meterStream || !prejoin || typeof AudioContext === 'undefined') return;
    const stream = meterStream;
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    const source = context.createMediaStreamSource(stream);
    source.connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    const measure = () => {
      analyser.getByteTimeDomainData(samples);
      const sum = samples.reduce((total, sample) => total + ((sample - 128) / 128) ** 2, 0);
      setMicLevel(Math.min(100, Math.round(Math.sqrt(sum / samples.length) * 100)));
    };
    measure();
    const timer = window.setInterval(measure, 100);
    return () => {
      window.clearInterval(timer);
      source.disconnect();
      void context.close();
    };
  }, [meterStream, prejoin]);
  useEffect(() => {
    if (!session || (state !== 'live' && state !== 'needs_user_gesture')) return;
    const chosen = chosenMode.current;
    // The session was created in the chosen mode; only a change made since needs sending.
    if (chosen && session.getInputMode() !== chosen) void session.setInputMode(chosen);
    else setMode(session.getInputMode());
  }, [session, state]);
  const act = (task: Promise<unknown>) => {
    void task.catch((cause: unknown) =>
      setLocalError(cause instanceof Error ? cause.message : 'Action failed'),
    );
  };
  const start = () => {
    setLocalError('');
    setCameraChoice({ from: null, on: false });
    // The meter's stream may be replaced or stopped by the start; Test microphone reopens it.
    setMeterStream(null);
    setMicLevel(0);
    act(
      room.connect(persona, metadata, video.current ?? undefined, {
        createSession,
        inputMode: chosenMode.current,
        devices: devices.selected,
        camera: cameraNeed,
      }),
    );
  };
  const finish = () => {
    // The call is over here even when the server's confirmation is late.
    if (ending.current) return;
    ending.current = true;
    act(
      room.end().finally(() => {
        ending.current = false;
        callObserver(onEnd, undefined);
      }),
    );
  };
  const cameraToggle = () => {
    const next = !camera;
    const owner = cameraOwner;
    const action = ++cameraAction.current;
    setCameraChoice({ from: owner, on: next });
    const change = async () => {
      try {
        if (owner) await owner.setCameraEnabled(next);
        else if (next)
          await room.client.prepareCamera({ deviceId: devices.selected.camera || undefined });
        else room.client.releaseCamera();
        // Browsers name the cameras only once one was allowed.
        if (next) devices.refresh();
        if (action === cameraAction.current) refreshPreview((old) => old + 1);
      } catch (cause) {
        if (action !== cameraAction.current) return;
        setCameraChoice({ from: owner, on: owner?.isCameraEnabled() ?? false });
        throw cause;
      }
    };
    act(change());
  };
  const chooseCamera = async (id: string) => {
    await devices.setCamera(id);
    if (!cameraOwner && camera) {
      if (!id) room.client.releaseCamera();
      await room.client.prepareCamera({ deviceId: id || undefined });
    }
    refreshPreview((old) => old + 1);
  };
  const choose = (
    label: string,
    list: MediaDeviceInfo[],
    selected: string,
    change: (id: string) => Promise<void>,
  ) => (
    <label className="psdk-device">
      {label}
      <select
        aria-label={label}
        value={selected}
        onChange={(event) => act(change(event.target.value))}
      >
        <option value="">Default</option>
        {list.map((item) => (
          <option key={item.deviceId} value={item.deviceId}>
            {item.label || item.deviceId}
          </option>
        ))}
      </select>
    </label>
  );
  const name = (value: string | null) =>
    value ? value.charAt(0).toUpperCase() + value.slice(1) : 'provider';
  // Where a failover goes: the server's answer, else the first provider the grant has left.
  const to = failover?.to || session?.getRemainingProviders()[0] || null;
  // The same choice `switchProvider()` has: providers left in the grant, or used before.
  const canSwitchProvider =
    session !== null &&
    [...session.getRemainingProviders(), ...usedProviders].some(
      (candidate) => candidate !== session.getActiveProvider(),
    );
  return (
    <section
      ref={root}
      tabIndex={-1}
      className={`psdk-room ${className}`}
      data-state={state}
      onFocus={() => {
        hadFocus.current = true;
      }}
      onBlur={(event) => {
        // Focus moving out of the room; removal of the focused control keeps the flag.
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          hadFocus.current = false;
      }}
    >
      <div className="psdk-stage">
        <div className="psdk-video" ref={video} role="region" aria-label="Avatar video">
          {['live', 'failing_over', 'needs_user_gesture'].includes(state) && (
            <span className="psdk-badge">{name(provider)}</span>
          )}
          {((state === 'failing_over' &&
            (!network ||
              network.state === 'back' ||
              (network.state === 'lost' && network.side === 'provider'))) ||
            (state === 'connecting' && failover && failover.from !== failover.to)) && (
            <div className="psdk-overlay" role="status">
              <span className="psdk-spinner" />
              {to ? `Switching to ${name(to)}…` : 'Switching provider…'}
              <small>
                {name(failover?.from ?? provider)} → {name(to)} ·{' '}
                {failover?.reason ?? 'provider failure'}
              </small>
            </div>
          )}
        </div>
        {camera && (
          <video
            className="psdk-preview"
            ref={preview}
            autoPlay
            muted
            playsInline
            aria-label="Camera preview"
          />
        )}
        {['idle', 'ended', 'error'].includes(state) && (
          <div className="psdk-prejoin">
            {state === 'idle' && (
              <>
                <h2>{labels.title ?? 'Ready to talk?'}</h2>
                <p>
                  {cameraNeed === 'required'
                    ? 'Choose your devices, then allow microphone and camera access to begin.'
                    : 'Choose your devices, then allow microphone access to begin.'}
                </p>
              </>
            )}
            {state === 'ended' && (
              <>
                <h2>Session ended</h2>
                {idle?.state === 'ended' && (
                  <p>{labels.idleEnded ?? 'The call ended because nobody was speaking.'}</p>
                )}
                <p>
                  Duration: {Math.floor(((endedAt ?? startedAt ?? 0) - (startedAt ?? 0)) / 1000)}s ·
                  Providers: {usedProviders.map(name).join(', ')}
                </p>
              </>
            )}
            {state === 'error' && (
              <>
                <h2>Could not connect</h2>
                <p role="alert" data-code={error?.code}>
                  {readableError(error)}
                </p>
                {error?.code === 'mic_permission_denied' && (
                  <p>Allow microphone access in your browser settings, then retry.</p>
                )}
                {error?.code === 'camera_permission_denied' && (
                  <p>Allow camera access in your browser settings, then retry.</p>
                )}
              </>
            )}
            {(state === 'idle' || state === 'error') && (
              <div className="psdk-devices">
                {choose('Microphone', devices.microphones, devices.selected.mic, async (id) => {
                  if (id !== devices.selected.mic) {
                    setMeterStream(null);
                    setMicLevel(0);
                  }
                  await devices.setMic(id);
                })}
                {cameraControls &&
                  choose('Camera', devices.cameras, devices.selected.camera, chooseCamera)}
                {choose('Speaker', devices.speakers, devices.selected.speaker, devices.setSpeaker)}
                <div
                  className="psdk-meter"
                  role="meter"
                  aria-label="Microphone level"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={micLevel}
                >
                  <span style={{ width: `${micLevel}%` }} />
                </div>
                <button
                  type="button"
                  onClick={() =>
                    act(
                      room.client
                        .prepareMicrophone({ deviceId: devices.selected.mic || undefined })
                        .then(() => {
                          setLocalError('');
                          devices.refresh();
                          setMeterStream(room.client.devices.getStream() ?? null);
                        }),
                    )
                  }
                >
                  Test microphone
                </button>
                {cameraControls && (
                  <button type="button" onClick={cameraToggle}>
                    {camera ? 'Turn camera off' : 'Preview camera'}
                  </button>
                )}
              </div>
            )}
            <button type="button" className="psdk-primary" ref={primaryButton} onClick={start}>
              {state === 'ended' ? 'Start again' : state === 'error' ? 'Retry' : 'Start'}
            </button>
          </div>
        )}
        {state === 'requesting_permissions' && (
          <div className="psdk-status" role="status">
            <span className="psdk-spinner" />
            {cameraNeed === 'required' ? 'Allow microphone and camera' : 'Allow microphone'}
            <small>Allow access in your browser to start the session.</small>
            <button type="button" ref={cancelButton} onClick={() => act(room.end())}>
              Cancel
            </button>
          </div>
        )}
        {state === 'connecting' && (
          <div className="psdk-status" role="status">
            <span className="psdk-spinner" />
            {provider ? `Connecting to ${name(provider)}…` : 'Connecting…'}
            <small>{elapsed}s elapsed</small>
            <button type="button" ref={cancelButton} onClick={() => act(room.end())}>
              Cancel
            </button>
          </div>
        )}
        {state === 'needs_user_gesture' && (
          <div className="psdk-status">
            <button
              type="button"
              className="psdk-primary"
              onClick={() => session && act(session.resumeAudio())}
            >
              Tap to enable audio
            </button>
          </div>
        )}
        {localError && <p role="alert">{localError}</p>}
        {!prejoin && network && networkNotice[network.state] && (
          <p className="psdk-caption" role="status">
            {networkNotice[network.state]}
          </p>
        )}
        {!prejoin && session && endingSoon === session && (
          <p className="psdk-caption" role="status">
            {labels.endingSoon ?? 'The call ends soon.'}
          </p>
        )}
        {idle?.state === 'idle' && idle.ends_in_seconds !== null && !prejoin && (
          <p className="psdk-caption" role="status">
            {labels.idle ?? 'Are you still there? The call ends soon if nobody speaks.'}
          </p>
        )}
        {['live', 'failing_over', 'needs_user_gesture'].includes(state) && (
          <div className="psdk-controls">
            <button
              type="button"
              disabled={state === 'failing_over'}
              onClick={() => {
                setMicChoice({ from: session, on: !mic });
                if (session) act(session.setMicEnabled(!mic));
              }}
            >
              {mic ? 'Mute microphone' : 'Unmute microphone'}
            </button>
            {cameraControls && (
              <button type="button" disabled={state === 'failing_over'} onClick={cameraToggle}>
                {camera ? 'Turn camera off' : 'Turn camera on'}
              </button>
            )}
            <button
              type="button"
              disabled={state === 'failing_over'}
              onClick={() => {
                const next = mode === 'hands_free' ? 'push_to_talk' : 'hands_free';
                chosenMode.current = next;
                setMode(next);
                if (session) act(session.setInputMode(next));
                // Space must now talk, not press this button again.
                if (next === 'push_to_talk') root.current?.focus();
              }}
            >
              {mode === 'hands_free' ? 'Use push to talk' : 'Use hands free'}
            </button>
            {mode === 'push_to_talk' && (
              <button
                type="button"
                disabled={state === 'failing_over' || !ptt.available}
                aria-label="Hold to talk"
                aria-describedby={ptt.available ? undefined : talkWaitId}
                className={ptt.pressed ? 'psdk-talk psdk-talking' : 'psdk-talk'}
                {...ptt.buttonProps}
              >
                {ptt.pressed ? 'Listening…' : 'Hold to talk'}
              </button>
            )}
            {showInterrupt && (
              <button
                type="button"
                disabled={!speaking || state !== 'live'}
                onClick={() => {
                  session?.interrupt();
                  callObserver(onInterrupt, undefined);
                }}
              >
                Interrupt
              </button>
            )}
            {showProviderSwitch && canSwitchProvider && (
              <button
                type="button"
                disabled={state === 'failing_over'}
                onClick={() => act(room.switchProvider())}
              >
                Switch provider
              </button>
            )}
            {state !== 'failing_over' && (
              <details className="psdk-devices">
                <summary>Devices</summary>
                {choose('Microphone', devices.microphones, devices.selected.mic, devices.setMic)}
                {cameraControls &&
                  choose('Camera', devices.cameras, devices.selected.camera, chooseCamera)}
                {choose('Speaker', devices.speakers, devices.selected.speaker, devices.setSpeaker)}
              </details>
            )}
            {cameraControls && (
              <span role="status">
                {state !== 'failing_over' && shared
                  ? 'Camera shared with avatar'
                  : camera
                    ? 'Camera preview only'
                    : 'Camera off'}
              </span>
            )}
            <button type="button" ref={endButton} onClick={finish}>
              End
            </button>
          </div>
        )}
        {mode === 'push_to_talk' &&
          ['live', 'failing_over', 'needs_user_gesture'].includes(state) && (
            <p className="psdk-caption" role="status" aria-label="Push to talk" aria-live="polite">
              {!ptt.available ? (
                <span id={talkWaitId}>{labels.waiting ?? 'Wait for the greeting to finish…'}</span>
              ) : ptt.turn?.state === 'failed' ? (
                'Your message could not be sent. Try again.'
              ) : ptt.missed ? (
                (labels.missed ?? "Didn't catch that")
              ) : ptt.turn?.state === 'listening' ? (
                ptt.turn.text || (labels.listening ?? 'Listening…')
              ) : ptt.turn?.state === 'settling' ? (
                (labels.sending ?? 'Sending…')
              ) : (
                ''
              )}
            </p>
          )}
      </div>
      {showTranscript && (
        <aside className="psdk-transcript">
          <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
            Transcript {collapsed ? 'Show' : 'Hide'}
          </button>
          {!collapsed && (
            <div className="psdk-turns">
              {/* Only finished turns enter the live region: partial captions change on every
                  word and would make screen readers chatter. */}
              <div role="log" aria-label="Transcript" aria-live="polite">
                {turns
                  .filter((turn) => turn.final)
                  .map((turn) => (
                    <p
                      className="psdk-turn"
                      key={JSON.stringify([turn.attempt, turn.provider, turn.id])}
                    >
                      <strong>{turn.role === 'assistant' ? 'Avatar' : 'You'}:</strong> {turn.text}
                      {turn.interrupted && ' (interrupted)'}
                    </p>
                  ))}
              </div>
              {turns
                .filter((turn) => !turn.final)
                .map((turn) => (
                  <p
                    className="psdk-turn psdk-partial"
                    key={JSON.stringify([turn.attempt, turn.provider, turn.id])}
                    aria-hidden="true"
                  >
                    <strong>{turn.role === 'assistant' ? 'Avatar' : 'You'}:</strong> {turn.text}
                  </p>
                ))}
              <div ref={endOfTranscript} />
            </div>
          )}
        </aside>
      )}
    </section>
  );
}
