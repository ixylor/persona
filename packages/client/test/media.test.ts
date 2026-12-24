// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceManager } from '../src/media';
import { ConformanceStream, ConformanceTrack } from './conformance/adapter.conformance';

const media = (tracks: ConformanceTrack[]): MediaStream =>
  new ConformanceStream(tracks) as unknown as MediaStream;
let manager: DeviceManager;
let getUserMedia: ReturnType<typeof vi.fn>;
let addEventListener: ReturnType<typeof vi.fn>;
let removeEventListener: ReturnType<typeof vi.fn>;
let onChange: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  ConformanceTrack.all.length = 0;
  Object.defineProperty(globalThis, 'MediaStream', {
    configurable: true,
    value: ConformanceStream,
  });
  getUserMedia = vi.fn(() => Promise.resolve(media([new ConformanceTrack('audio')])));
  addEventListener = vi.fn((_name: string, callback: () => void) => {
    onChange = callback;
  });
  removeEventListener = vi.fn();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: () => Promise.resolve([{ deviceId: 'mic-1' }]),
      addEventListener,
      removeEventListener,
    },
  });
  manager = new DeviceManager();
});
afterEach(() => {
  manager.stop();
  expect(vi.getTimerCount()).toBe(0);
  expect(ConformanceTrack.all.every((track) => track.stopped)).toBe(true);
  vi.useRealTimers();
});

describe('DeviceManager', () => {
  it('rejects enumeration asynchronously when browser media is unavailable', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });

    await expect(manager.listDevices()).rejects.toMatchObject({ code: 'media_unsupported' });
  });

  it('subscribes without throwing when browser media is unavailable', () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });

    const off = manager.onDeviceChange(vi.fn());

    expect(() => off()).not.toThrow();
  });

  it('keeps device-change subscribers through stop (StrictMode re-mount)', () => {
    const changes = vi.fn();
    const off = manager.onDeviceChange(changes);

    manager.stop();
    onChange?.();

    expect(changes).toHaveBeenCalledOnce();
    expect(removeEventListener).not.toHaveBeenCalled();
    off();
    expect(removeEventListener).toHaveBeenCalledOnce();
  });

  it('enumerates devices and removes the last device-change listener', async () => {
    const changes = vi.fn();
    const off = manager.onDeviceChange(changes);
    expect(await manager.listDevices()).toEqual([{ deviceId: 'mic-1' }]);
    onChange?.();
    expect(changes).toHaveBeenCalledOnce();
    off();
    off();
    expect(removeEventListener).toHaveBeenCalledOnce();
  });
  it('keeps the device-change listener until all subscribers leave', () => {
    const first = manager.onDeviceChange(vi.fn());
    const second = manager.onDeviceChange(vi.fn());
    first();
    expect(removeEventListener).not.toHaveBeenCalled();
    second();
    expect(removeEventListener).toHaveBeenCalledOnce();
    expect(addEventListener).toHaveBeenCalledOnce();
  });
  it('reports prompt state without requested media and rejects a clone before permission', () => {
    expect(manager.getStream()).toBeUndefined();
    expect(manager.getPreviewStream()).toBeUndefined();
    expect(() => manager.clone()).toThrow(
      expect.objectContaining({ code: 'mic_permission_denied' }),
    );
  });
  it('owns a granted stream and returns independent provider and camera preview clones', async () => {
    const original = media([new ConformanceTrack('audio'), new ConformanceTrack('video')]);
    getUserMedia.mockResolvedValueOnce(original);
    expect(await manager.requestPermissions({ audio: true, video: true })).toEqual({
      audio: 'granted',
      video: 'granted',
    });
    const provider = manager.clone();
    const preview = manager.getPreviewStream();
    expect(provider).not.toBe(original);
    expect(provider.getVideoTracks()).toHaveLength(0);
    expect(preview?.getAudioTracks()).toHaveLength(0);
    expect(preview?.getVideoTracks()).toHaveLength(1);
    provider.getTracks().forEach((track) => {
      track.stop();
    });
    preview?.getTracks().forEach((track) => {
      track.stop();
    });
  });
  it('retains camera media when replacing microphone permission', async () => {
    const oldAudio = new ConformanceTrack('audio');
    const video = new ConformanceTrack('video');
    getUserMedia.mockResolvedValueOnce(media([oldAudio, video]));
    await manager.requestPermissions({ audio: true, video: true });
    getUserMedia.mockResolvedValueOnce(media([new ConformanceTrack('audio')]));
    await manager.requestPermissions({ audio: true, video: false });
    expect(oldAudio.stopped).toBe(true);
    expect(video.stopped).toBe(false);
    expect(manager.getStream()?.getVideoTracks()).toHaveLength(1);
  });
  it('replaces an existing camera track when video permission is requested again', async () => {
    const oldVideo = new ConformanceTrack('video');
    getUserMedia.mockResolvedValueOnce(media([oldVideo]));
    await manager.requestPermissions({ audio: false, video: true });
    getUserMedia.mockResolvedValueOnce(media([new ConformanceTrack('video')]));
    expect(await manager.requestPermissions({ audio: false, video: true })).toEqual({
      audio: 'prompt',
      video: 'granted',
    });
    expect(oldVideo.stopped).toBe(true);
  });
  it('reports denied permissions without retaining a stream', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    expect(await manager.requestPermissions({ audio: true, video: true })).toEqual({
      audio: 'denied',
      video: 'denied',
    });
    expect(manager.getStream()).toBeUndefined();
  });
  it('surfaces non-permission media errors with a stable code', async () => {
    getUserMedia.mockRejectedValueOnce(new Error('device unavailable'));
    await expect(manager.requestPermissions({ audio: true, video: false })).rejects.toMatchObject({
      code: 'media_error',
    });
  });
  it('requests a camera before a microphone and reuses it until replacement', async () => {
    const first = new ConformanceTrack('video');
    getUserMedia.mockResolvedValueOnce(media([first]));
    await manager.requestCamera();
    await manager.requestCamera();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    getUserMedia.mockResolvedValueOnce(media([new ConformanceTrack('video')]));
    await manager.requestCamera('cam-2', true);
    expect(first.stopped).toBe(true);
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: false,
      video: { deviceId: { exact: 'cam-2' } },
    });
    manager.stopCamera();
    expect(manager.getStream()?.getVideoTracks()).toHaveLength(0);
  });

  it('stops preview clones and cancels pending camera replacement on Camera Off', async () => {
    getUserMedia.mockResolvedValueOnce(media([new ConformanceTrack('video')]));
    await manager.requestCamera();
    const preview = manager.getPreviewStream();
    let finish: (stream: MediaStream) => void = () => undefined;
    getUserMedia.mockReturnValueOnce(
      new Promise<MediaStream>((resolve) => {
        finish = resolve;
      }),
    );
    const pending = manager.requestCamera('other', true).catch((error: unknown) => error);
    manager.stopCamera();
    const late = new ConformanceTrack('video');
    finish(media([late]));
    await pending;
    expect(preview?.getVideoTracks()[0]?.readyState).toBe('ended');
    expect(late.stopped).toBe(true);
  });
  it('surfaces camera permission errors', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    await expect(manager.requestCamera()).rejects.toMatchObject({
      code: 'camera_permission_denied',
    });
  });
  it('selects a microphone with and without a prior stream', async () => {
    const first = new ConformanceTrack('audio');
    getUserMedia.mockResolvedValueOnce(media([first]));
    await manager.setMicDevice('mic-2');
    getUserMedia.mockResolvedValueOnce(media([new ConformanceTrack('audio')]));
    await manager.setMicDevice('mic-3');
    expect(first.stopped).toBe(true);
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: { deviceId: { exact: 'mic-3' } },
      video: false,
    });
  });
});

it('returns to the default microphone when "" is chosen', async () => {
  const devices = new DeviceManager();
  await devices.requestPermissions({ audio: true, video: false });
  await devices.setMicDevice('');
  expect(getUserMedia).toHaveBeenLastCalledWith({ audio: true, video: false });
  devices.stop();
});
