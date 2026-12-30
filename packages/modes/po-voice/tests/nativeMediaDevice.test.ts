import { expect, it, vi } from 'vitest';

import { NativeVoiceMediaDevice } from '../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/nativeMediaDevice.native';

const result = { paths: ['test.wav'], durationSeconds: 1, sizeMb: 1 };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const audio = { startRecording: vi.fn(), releaseCapture: vi.fn(), playPcm: vi.fn(), close: vi.fn() };
  const onRecording = vi.fn();
  const device = new NativeVoiceMediaDevice(audio, onRecording);
  return { device, audio, onRecording };
}

it('waits for a late grant and confirmed stop, fencing PCM and concurrent releases', async () => {
  const { device, audio, onRecording } = fixture();
  const controller = new AbortController();
  const pcm = vi.fn();
  const grant = deferred<{ stop: () => Promise<typeof result> }>();
  const stopped = deferred<typeof result>();
  const stop = vi.fn(() => stopped.promise);
  audio.startRecording.mockReturnValue(grant.promise);
  const pending = expect(device.startCapture(pcm, controller.signal)).rejects.toThrow('cancelled');
  controller.abort();
  const released = vi.fn();
  const release = device.releaseCapture().then(released);
  const close = device.close();
  expect(audio.startRecording.mock.calls[0][1].aborted).toBe(true);
  audio.startRecording.mock.calls[0][0].onPcm(new Uint8Array(2));
  grant.resolve({ stop });
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(released).not.toHaveBeenCalled();
  expect(pcm).not.toHaveBeenCalled();
  stopped.resolve(result);
  await Promise.all([release, close, pending]);
  expect(onRecording).toHaveBeenCalledOnce();
  expect(audio.releaseCapture).not.toHaveBeenCalled();
  expect(audio.close).not.toHaveBeenCalled();
});

it('latches unconfirmed startup cleanup instead of treating it as permission denial', async () => {
  const { device, audio } = fixture();
  audio.startRecording
    .mockRejectedValueOnce(new Error('Denied'))
    .mockRejectedValueOnce(Object.assign(new Error('uncertain'), { name: 'NativeReleaseError' }));
  await expect(device.startCapture(vi.fn())).rejects.toThrow('Denied');
  await device.releaseCapture();
  await expect(device.startCapture(vi.fn())).rejects.toThrow('uncertain');
  await expect(device.close()).rejects.toThrow('uncertain');
  await expect(device.startCapture(vi.fn())).rejects.toThrow('pending');
});

it('preserves failed handle release across repeated retirement', async () => {
  const { device, audio } = fixture();
  const stop = vi.fn().mockRejectedValue(new Error('not stopped'));
  audio.startRecording.mockResolvedValue({ stop });
  const capture = await device.startCapture(vi.fn());
  await expect(capture.stop()).rejects.toThrow('not stopped');
  await expect(device.releaseCapture()).rejects.toThrow('not stopped');
  expect(stop).toHaveBeenCalledOnce();
});
