import { Emitter } from './events';
import { PersonaError } from './errors';

/** Permissions for local microphone and camera. */
export interface MediaPermissions {
  audio: 'granted' | 'denied' | 'prompt';
  video: 'granted' | 'denied' | 'prompt';
}
/**
 * The browser media API, if present. DOM types claim it always exists, but it is undefined
 * on insecure origins (e.g. http://192.168.x.x) and in some embedded browsers.
 */
function availableMediaDevices(): MediaDevices | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
}
/** The browser media API, or a typed error on insecure origins and unsupported browsers. */
function mediaDevices(): MediaDevices {
  const devices = availableMediaDevices();
  if (!devices)
    throw new PersonaError(
      'media_unsupported',
      'This browser cannot use the microphone on this page. Open it over HTTPS or localhost.',
    );
  return devices;
}
/** Find an available audio track already owned by the browser client. */
export function liveMicrophone(
  stream?: MediaStream,
  deviceId?: string,
): MediaStreamTrack | undefined {
  return stream
    ?.getAudioTracks()
    .find(
      (track) =>
        track.readyState !== 'ended' && (!deviceId || track.getSettings().deviceId === deviceId),
    );
}
/** Find a live camera track already owned by the browser client. */
export function liveCamera(stream?: MediaStream): MediaStreamTrack | undefined {
  return stream?.getVideoTracks().find((track) => track.readyState !== 'ended');
}
/** Error for a connection whose microphone has not been prepared or has been lost. */
export function microphoneNotReady(): PersonaError {
  return new PersonaError('microphone_not_ready', 'Prepare the microphone before connecting.');
}
/** Error for a connection whose grant requires a camera that has not been prepared. */
export function cameraNotReady(): PersonaError {
  return new PersonaError('camera_not_ready', 'Prepare the camera before connecting.');
}
/** Owns the user's media stream, independent of provider clones. */
export class DeviceManager {
  private stream?: MediaStream;
  private readonly events = new Emitter<{ change: undefined }>();
  private listening = false;
  private subscribers = 0;
  /** Bumped by stop(); acquisitions started under an older epoch are discarded. */
  private epoch = 0;
  private cameraEpoch = 0;
  private readonly previews = new Set<MediaStreamTrack>();
  /** Enumerate available browser devices. */
  async listDevices(): Promise<MediaDeviceInfo[]> {
    return mediaDevices().enumerateDevices();
  }
  /** Request media access and keep the original stream owned by this manager. */
  async requestPermissions(
    options: { audio: boolean | MediaTrackConstraints; video: boolean | MediaTrackConstraints },
    signal?: AbortSignal,
  ): Promise<MediaPermissions> {
    const epoch = this.epoch;
    const cameraEpoch = options.video ? ++this.cameraEpoch : undefined;
    try {
      const browser = mediaDevices();
      if (typeof browser.getUserMedia !== 'function')
        throw new PersonaError(
          'media_unsupported',
          'Microphone access requires HTTPS or localhost.',
        );
      const next = this.current(epoch, await browser.getUserMedia(options), signal, cameraEpoch);
      if (!this.stream) this.stream = next;
      else {
        if (options.audio)
          this.stream.getAudioTracks().forEach((track) => {
            this.stream?.removeTrack(track);
            track.stop();
          });
        if (options.video) this.clearCameraTracks();
        next.getTracks().forEach((track) => this.stream?.addTrack(track));
      }
      return {
        audio: options.audio ? 'granted' : 'prompt',
        video: options.video ? 'granted' : 'prompt',
      };
    } catch (cause) {
      if (cause instanceof PersonaError) throw cause;
      if (cause instanceof DOMException && cause.name === 'NotAllowedError')
        return {
          audio: options.audio ? 'denied' : 'prompt',
          video: options.video ? 'denied' : 'prompt',
        };
      throw new PersonaError('media_error', 'Could not access media devices', undefined, cause);
    }
  }
  /** Stop a stream that arrived after stop(); a released manager must not reopen devices. */
  private current(
    epoch: number,
    stream: MediaStream,
    signal?: AbortSignal,
    cameraEpoch?: number,
  ): MediaStream {
    if (
      epoch === this.epoch &&
      !signal?.aborted &&
      (cameraEpoch === undefined || cameraEpoch === this.cameraEpoch)
    )
      return stream;
    stream.getTracks().forEach((track) => {
      track.stop();
    });
    throw new PersonaError('aborted', 'Media was released while the request was pending');
  }
  /** Subscribe to device changes. */
  onDeviceChange(callback: () => void): () => void {
    // Unsupported media (insecure origin): subscribing is a no-op, never a throw.
    const devices = availableMediaDevices();
    if (!this.listening && devices) {
      devices.addEventListener('devicechange', this.changed);
      this.listening = true;
    }
    this.subscribers++;
    const off = this.events.on('change', callback);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      off();
      this.subscribers = Math.max(0, this.subscribers - 1);
      if (this.subscribers === 0 && this.listening) {
        navigator.mediaDevices.removeEventListener('devicechange', this.changed);
        this.listening = false;
      }
    };
  }
  private readonly changed = (): void => {
    this.events.emit('change', undefined);
  };
  /** Get the SDK-owned stream. */
  getStream(): MediaStream | undefined {
    return this.stream;
  }
  /**
   * Create a per-attempt copy for an adapter. Providers do not take ownership of a track
   * they are given: Daily keeps a caller-supplied `audioSource` caller-owned (it never stops
   * it, and only `startAudioOff` keeps it from sending before controls apply), so each
   * adapter stops its own clone on `stop()`; this manager keeps and stops the original.
   */
  clone(): MediaStream {
    if (!this.stream)
      throw new PersonaError('mic_permission_denied', 'Microphone access is required');
    return this.stream.getVideoTracks().length
      ? new MediaStream(this.stream.getAudioTracks().map((track) => track.clone()))
      : this.stream.clone();
  }
  /** Create a local camera preview stream. */
  getPreviewStream(): MediaStream | undefined {
    const tracks = this.stream?.getVideoTracks().filter((track) => track.readyState !== 'ended');
    if (!tracks?.length) return undefined;
    for (const old of this.previews) {
      if (old.readyState === 'ended') this.previews.delete(old);
    }
    const clones = tracks.map((track) => track.clone());
    for (const clone of clones) this.previews.add(clone);
    return new MediaStream(clones);
  }
  /** Request a local camera track while retaining the current microphone. */
  async requestCamera(id?: string, replace = false): Promise<void> {
    if (liveCamera(this.stream) && !replace) return;
    const epoch = this.epoch;
    const cameraEpoch = ++this.cameraEpoch;
    let camera: MediaStream;
    try {
      camera = await mediaDevices().getUserMedia({
        audio: false,
        video: id ? { deviceId: { exact: id } } : true,
      });
    } catch (cause) {
      if (cause instanceof PersonaError) throw cause;
      throw new PersonaError(
        'camera_permission_denied',
        'Could not access camera',
        undefined,
        cause,
      );
    }
    this.current(epoch, camera, undefined, cameraEpoch);
    if (!this.stream) {
      this.stream = camera;
      return;
    }
    this.clearCameraTracks();
    camera.getVideoTracks().forEach((track) => this.stream?.addTrack(track));
  }
  /** Stop the SDK-owned camera tracks. */
  stopCamera(): void {
    ++this.cameraEpoch;
    this.clearCameraTracks();
  }
  private clearCameraTracks(): void {
    for (const track of this.previews) track.stop();
    this.previews.clear();
    this.stream?.getVideoTracks().forEach((track) => {
      this.stream?.removeTrack(track);
      track.stop();
    });
  }
  /** Replace the selected microphone stream. */
  async setMicDevice(id: string): Promise<void> {
    const epoch = this.epoch;
    const next = this.current(
      epoch,
      await mediaDevices().getUserMedia({
        audio: id ? { deviceId: { exact: id } } : true, // '' is the browser's default
        video: false,
      }),
    );
    this.stream?.getAudioTracks().forEach((track) => {
      this.stream?.removeTrack(track);
      track.stop();
    });
    if (!this.stream) this.stream = next;
    else next.getAudioTracks().forEach((track) => this.stream?.addTrack(track));
  }
  /** The device a kind of track really comes from, when the browser tells. */
  deviceId(kind: 'audio' | 'video'): string | undefined {
    const track = this.stream?.getTracks().find((item) => item.kind === kind);
    return track?.getSettings().deviceId;
  }
  /**
   * Release owned media. Device-change subscriptions stay until their own unsubscribe runs
   * (the last one removes the browser listener), so a stop() scheduled by an unmount never
   * drops a subscriber registered by the next mount (React StrictMode re-mounts).
   */
  stop(): void {
    this.epoch++;
    this.stopCamera();
    this.stream?.getTracks().forEach((track) => {
      track.stop();
    });
    this.stream = undefined;
  }
}
