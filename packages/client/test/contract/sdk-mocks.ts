import type { AnamClient, EventCallbacks, InputAudioState } from '@anam-ai/js-sdk';
import { AnamEvent, AudioPermissionState } from '@anam-ai/js-sdk';
import type {
  DailyCall,
  DailyCallFactory,
  DailyDeviceInfos,
  DailyEvent,
  DailyEventObject,
  DailyParticipant,
  DailyParticipantsObject,
} from '@daily-co/daily-js';

type AnamMethods = Pick<
  AnamClient,
  | 'addListener'
  | 'removeListener'
  | 'streamToVideoElement'
  | 'stopStreaming'
  | 'muteInputAudio'
  | 'unmuteInputAudio'
  | 'changeAudioInputDevice'
  | 'interruptPersona'
  | 'getActiveSessionId'
  | 'sendUserMessage'
  | 'talk'
  | 'sendDataMessage'
>;

interface AnamSdkMock {
  client: AnamMethods;
  emit<K extends AnamEvent>(event: K, ...args: Parameters<EventCallbacks[K]>): void;
  listenerCount(): number;
  readonly stopped: boolean;
  readonly muted: boolean;
  readonly device: string | undefined;
  readonly interrupted: number;
  /** Texts passed to `sendUserMessage`, in order. */
  readonly userMessages: string[];
  /** Texts passed to `talk`, in order. */
  readonly said: string[];
  /** Raw strings passed to `sendDataMessage`, in order. */
  readonly dataMessages: string[];
  /** Make `sendDataMessage` throw (as the SDK does before a session starts). */
  failDataMessages(fail: boolean): void;
  /** Simulate the SDK learning its engine session id (it sets it before SESSION_READY). */
  setSessionId(id: string | null): void;
}

/** SDK-shaped Anam mock with typed event names and method signatures. */
export function createAnamSdkMock(): AnamSdkMock {
  const listeners = new Map<AnamEvent, Set<(...args: unknown[]) => void>>();
  let stopped = false;
  let muted = false;
  let device: string | undefined;
  let interrupted = 0;
  let inputStream: MediaStream | undefined;
  let sessionId: string | null = null;
  const userMessages: string[] = [];
  const said: string[] = [];
  const dataMessages: string[] = [];
  let dataFails = false;
  const client = {
    getActiveSessionId(): string | null {
      return sessionId;
    },
    addListener<K extends AnamEvent>(event: K, callback: EventCallbacks[K]): void {
      const set = listeners.get(event) ?? new Set<(...args: unknown[]) => void>();
      set.add(callback as (...args: unknown[]) => void);
      listeners.set(event, set);
    },
    removeListener<K extends AnamEvent>(event: K, callback: EventCallbacks[K]): void {
      listeners.get(event)?.delete(callback as (...args: unknown[]) => void);
    },
    streamToVideoElement(_id: string, stream?: MediaStream): Promise<void> {
      inputStream = stream;
      return Promise.resolve();
    },
    stopStreaming(): Promise<void> {
      stopped = true;
      inputStream?.getTracks().forEach((track) => {
        track.stop();
      });
      return Promise.resolve();
    },
    muteInputAudio(): InputAudioState {
      muted = true;
      return { isMuted: true, permissionState: AudioPermissionState.GRANTED };
    },
    unmuteInputAudio(): InputAudioState {
      muted = false;
      return { isMuted: false, permissionState: AudioPermissionState.GRANTED };
    },
    changeAudioInputDevice(id: string): Promise<void> {
      device = id;
      return Promise.resolve();
    },
    interruptPersona(): void {
      interrupted++;
    },
    sendUserMessage(content: string): void {
      userMessages.push(content);
    },
    talk(content: string): Promise<void> {
      said.push(content);
      return Promise.resolve();
    },
    sendDataMessage(message: string): void {
      if (dataFails) throw new Error('Failed to send message: session is not started.');
      dataMessages.push(message);
    },
  } satisfies AnamMethods;
  return {
    client,
    emit<K extends AnamEvent>(event: K, ...args: Parameters<EventCallbacks[K]>): void {
      if (event === AnamEvent.SESSION_READY && typeof args[0] === 'string') sessionId = args[0];
      for (const callback of listeners.get(event) ?? []) callback(...args);
    },
    listenerCount: () => [...listeners.values()].reduce((count, set) => count + set.size, 0),
    setSessionId(id: string | null): void {
      sessionId = id;
    },
    get stopped() {
      return stopped;
    },
    get muted() {
      return muted;
    },
    get device() {
      return device;
    },
    get interrupted() {
      return interrupted;
    },
    userMessages,
    said,
    dataMessages,
    failDataMessages(fail: boolean): void {
      dataFails = fail;
    },
  };
}

type DailyMethods = Pick<
  DailyCall,
  | 'on'
  | 'off'
  | 'join'
  | 'leave'
  | 'destroy'
  | 'setLocalAudio'
  | 'setLocalVideo'
  | 'setInputDevicesAsync'
  | 'sendAppMessage'
  | 'participants'
>;

interface DailySdkMock {
  call: DailyMethods;
  factory: Pick<DailyCallFactory, 'createCallObject' | 'getCallInstance'>;
  emit<T extends DailyEvent>(event: T, value: DailyEventObject<T>): void;
  listenerCount(): number;
  readonly options: Parameters<DailyCallFactory['createCallObject']>[0];
  readonly destroyed: boolean;
  readonly left: boolean;
  readonly muted: boolean;
  readonly camera: boolean;
  readonly device: string | undefined;
  readonly interrupted: number;
  /** `conversation.respond` interactions broadcast with `sendAppMessage`, in order. */
  readonly responds: unknown[];
  /** Every app message sent, in order. */
  readonly sent: unknown[];
}
/** Daily session id of the local participant in the mock call. */
export const LOCAL_DAILY_SESSION_ID = 'local-session';

/** SDK-shaped Daily mock with typed event handlers and call methods. */
export function createDailySdkMock(): DailySdkMock {
  const listeners = new Map<DailyEvent, Set<(event: unknown) => void>>();
  let destroyed = false;
  let left = false;
  let options: Parameters<DailyCallFactory['createCallObject']>[0];
  let muted = false;
  let camera = false;
  let device: string | undefined;
  let interrupted = 0;
  const responds: unknown[] = [];
  const sent: unknown[] = [];
  const call = {
    participants(): DailyParticipantsObject {
      return {
        local: { session_id: LOCAL_DAILY_SESSION_ID } as DailyParticipant,
      };
    },
    on<T extends DailyEvent>(event: T, handler: (event: DailyEventObject<T>) => void): DailyCall {
      const set = listeners.get(event) ?? new Set<(value: unknown) => void>();
      set.add(handler as (value: unknown) => void);
      listeners.set(event, set);
      return call as DailyCall;
    },
    off<T extends DailyEvent>(event: T, handler: (event: DailyEventObject<T>) => void): DailyCall {
      listeners.get(event)?.delete(handler as (value: unknown) => void);
      return call as DailyCall;
    },
    join(): Promise<void> {
      return Promise.resolve();
    },
    leave(): Promise<void> {
      left = true;
      return Promise.resolve();
    },
    destroy(): Promise<void> {
      destroyed = true;
      listeners.clear();
      return Promise.resolve();
    },
    setLocalAudio(enabled: boolean): DailyCall {
      muted = !enabled;
      return call as DailyCall;
    },
    setLocalVideo(enabled: boolean): DailyCall {
      camera = enabled;
      return call as DailyCall;
    },
    setInputDevicesAsync(input: {
      audioDeviceId?: string | false | null;
      videoDeviceId?: string | false | null;
    }): Promise<DailyDeviceInfos> {
      device =
        typeof input.audioDeviceId === 'string'
          ? input.audioDeviceId
          : typeof input.videoDeviceId === 'string'
            ? input.videoDeviceId
            : undefined;
      return Promise.resolve({} as DailyDeviceInfos);
    },
    sendAppMessage(data: unknown, to?: string): DailyCall {
      sent.push(data);
      if (
        typeof data === 'object' &&
        data !== null &&
        'event_type' in data &&
        data.event_type === 'conversation.interrupt'
      )
        interrupted++;
      if (
        typeof data === 'object' &&
        data !== null &&
        'event_type' in data &&
        data.event_type === 'conversation.respond' &&
        to === '*'
      )
        responds.push(data);
      return call as DailyCall;
    },
  } satisfies DailyMethods;
  const factory = {
    createCallObject(initial?: Parameters<DailyCallFactory['createCallObject']>[0]): DailyCall {
      // The real SDK throws for these keys when they are present but undefined.
      for (const key of ['audioSource', 'videoSource'] as const)
        if (initial && key in initial && initial[key] === undefined)
          throw new Error(key + ' must be a MediaStreamTrack, boolean, or a string');
      options = initial;
      muted = initial?.startAudioOff === true;
      camera = initial?.startVideoOff !== true;
      return call as DailyCall;
    },
    getCallInstance(): DailyCall | undefined {
      return undefined;
    },
  } satisfies Pick<DailyCallFactory, 'createCallObject' | 'getCallInstance'>;
  return {
    call,
    factory,
    emit<T extends DailyEvent>(event: T, value: DailyEventObject<T>): void {
      for (const callback of listeners.get(event) ?? []) callback(value);
    },
    listenerCount: () => [...listeners.values()].reduce((count, set) => count + set.size, 0),
    get options() {
      return options;
    },
    get destroyed() {
      return destroyed;
    },
    get left() {
      return left;
    },
    get muted() {
      return muted;
    },
    get camera() {
      return camera;
    },
    get device() {
      return device;
    },
    get interrupted() {
      return interrupted;
    },
    responds,
    sent,
  };
}
