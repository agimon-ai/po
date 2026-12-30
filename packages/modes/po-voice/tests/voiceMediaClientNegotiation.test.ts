import { afterEach, expect, it, vi } from 'vitest';

import {
  VoiceMediaClient,
  type CancellableMediaDevice,
  type ContactAwareMediaTransport,
} from '../src/dataTypes/voiceMediaClient';
import type { VoiceMediaCapture, VoiceMediaClientEvent, VoiceMediaConnectResult } from '../src/types/clientMedia';

const capture = {
  sequence: 1,
  type: 'capture-start',
  captureId: 'first',
  sampleRate: 16000,
  channels: 1,
  bitsPerSample: 16,
  configuration: { mode: 'manual', activityControl: 'host' },
  acquisitionToken: 'daily',
  retirementGeneration: 5,
} as const;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(
  negotiated = true,
  recoverRelease?: ContactAwareMediaTransport['recoverRelease'],
  terminalDeviceRelease?: boolean,
) {
  const grant = deferred<VoiceMediaCapture>();
  const stop = vi.fn(async () => undefined);
  const releaseCapture = vi.fn(async () => {});
  const startCapture = vi.fn<CancellableMediaDevice['startCapture']>(() => grant.promise);
  const device: CancellableMediaDevice = {
    capabilities: {
      terminalDeviceRelease,
      capture: true,
      playback: false,
      captureActivity: false,
      autonomousOrchestration: false,
    },
    startCapture,
    releaseCapture,
    close: vi.fn(async () => {}),
    speak() {
      throw new Error('unexpected playback');
    },
  };
  const polls: Array<(event: VoiceMediaClientEvent) => void> = [];
  const connect = vi.fn<ContactAwareMediaTransport['connect']>(
    async () =>
      ({
        version: 7,
        cursor: 0,
        ...(recoverRelease
          ? {
              capabilities: {
                controlV2: true,
                releaseRecovery: true,
                switchRequestCorrelation: true,
                outputSuppressionControl: true,
              },
            }
          : {}),
        mediaConnectionId: 'issued',
        registrationGeneration: 4,
        ...(negotiated ? { terminalDeviceRelease: true, acquisitionToken: 'connect' } : {}),
      }) as VoiceMediaConnectResult,
  );
  const deviceReleased = vi.fn<NonNullable<ContactAwareMediaTransport['deviceReleased']>>(async () => {});
  const disconnect = vi.fn(async () => {});
  const transport: ContactAwareMediaTransport = {
    connect,
    deviceReleased,
    recoverRelease,
    disconnect,
    nextEvent: async () => new Promise((resolve) => polls.push(resolve)),
    sendAudio: vi.fn(async () => {}),
    captureStopped: vi.fn(async () => {}),
    playbackFinished: vi.fn(),
  };
  const client = new VoiceMediaClient('client', 'nonce', transport, device);
  client.start();
  return { client, connect, deviceReleased, disconnect, releaseCapture, startCapture, grant, stop, polls };
}
afterEach(() => vi.useRealTimers());

it('does not negotiate terminal release when the device explicitly lacks proof', async () => {
  vi.useFakeTimers();
  const f = fixture(true, undefined, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.connect.mock.calls[0]?.[2].terminalDeviceRelease).not.toBe(true);
  expect(f.client.negotiation?.terminalDeviceRelease).toBe(false);
  await f.client.stop();
});

it('joins a cancelled late grant before terminal proof, then waits for acknowledgment before rebind', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const ack = deferred<void>();
  f.deviceReleased.mockReturnValueOnce(ack.promise);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.connect.mock.calls[0]?.[2].terminalDeviceRelease).toBe(true);
  expect(f.client.registrationGeneration).toBe(4);
  expect(f.client.negotiation).not.toHaveProperty('acquisitionToken');
  f.polls[0]!(capture);
  await vi.advanceTimersByTimeAsync(0);
  f.polls[1]!({
    type: 'capture-abort',
    captureId: 'first',
    sequence: 2,
    terminalDeviceRelease: true,
    retirementGeneration: 5,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.startCapture.mock.calls[0]?.[1]?.aborted).toBe(true);
  const stopping = f.client.stop(false);
  expect(f.deviceReleased).not.toHaveBeenCalled();
  f.grant.resolve({ stop: f.stop });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.releaseCapture).toHaveBeenCalledOnce();
  expect(f.deviceReleased).toHaveBeenCalledExactlyOnceWith('client', 'issued', {
    acquisitionToken: 'daily',
    retirementGeneration: 5,
    hardwareReleased: true,
  });
  expect(f.disconnect).not.toHaveBeenCalled();
  ack.resolve();
  await stopping;
  expect(f.disconnect).toHaveBeenCalledOnce();
});

it('does not send acquisition proof to legacy hosts or retain their microphone', async () => {
  vi.useFakeTimers();
  const f = fixture(false);
  await vi.advanceTimersByTimeAsync(0);
  f.grant.resolve({ stop: f.stop });
  f.polls[0]!(capture);
  await vi.advanceTimersByTimeAsync(0);
  f.polls[1]!({ type: 'capture-stop', captureId: 'first', sequence: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.releaseCapture).toHaveBeenCalledOnce();
  await f.client.stop(false);
  expect(f.deviceReleased).not.toHaveBeenCalled();
});

it('retries only the exact physically released generation', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.deviceReleased.mockRejectedValueOnce(new Error('lost'));
  await vi.advanceTimersByTimeAsync(0);
  f.grant.resolve({ stop: f.stop });
  f.polls[0]!(capture);
  await vi.advanceTimersByTimeAsync(0);
  await expect(f.client.stop(false)).rejects.toThrow('lost');
  expect(await f.client.recoverRelease(6)).toBe(false);
  expect(await f.client.recoverRelease(5)).toBe(true);
  expect(await f.client.recoverRelease(5)).toBe(false);
  expect(f.deviceReleased.mock.calls[1]).toEqual(f.deviceReleased.mock.calls[0]);
});

it('does not certify a failed hardware teardown', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.releaseCapture.mockRejectedValueOnce(new Error('failed'));
  await vi.advanceTimersByTimeAsync(0);
  f.grant.resolve({ stop: f.stop });
  f.polls[0]!(capture);
  await vi.advanceTimersByTimeAsync(0);
  await expect(f.client.stop(false)).rejects.toThrow('shutdown failed');
  expect(f.deviceReleased.mock.calls[0]?.[2]).toMatchObject({
    hardwareReleased: false,
    teardownError: expect.any(String),
  });
  expect(await f.client.recoverRelease(5)).toBe(false);
});

it('fences an all-zero microphone even when buffers keep arriving', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await vi.advanceTimersByTimeAsync(0);
  f.grant.resolve({ stop: f.stop });
  f.polls[0]!(capture);
  await vi.advanceTimersByTimeAsync(9000);
  f.startCapture.mock.calls[0]![0](new Uint8Array(320));
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.disconnect).toHaveBeenCalledOnce();
  await f.client.stop();
});

it('uses authenticated negotiated recovery only after successful physical teardown', async () => {
  vi.useFakeTimers();
  const recover = vi.fn(async () => {});
  const f = fixture(true, recover);
  f.deviceReleased.mockRejectedValueOnce(new Error('lost'));
  await vi.advanceTimersByTimeAsync(0);
  f.grant.resolve({ stop: f.stop });
  f.polls[0]!(capture);
  await vi.advanceTimersByTimeAsync(0);
  await f.client.stop(false);
  expect(recover).toHaveBeenCalledExactlyOnceWith('client', 'issued', {
    action: 'recoverRelease',
    obligation: 'device',
    retirementGeneration: 5,
    acquisitionToken: 'daily',
    hardwareReleased: true,
  });
  expect(await f.client.recoverRelease(5)).toBe(false);
});

it('keeps only the latest within-session grant and ignores a stale terminal abort', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await vi.advanceTimersByTimeAsync(0);
  f.grant.resolve({ stop: f.stop });
  f.polls[0]!(capture);
  await vi.advanceTimersByTimeAsync(0);
  f.polls[1]!({ type: 'capture-stop', sequence: 2, captureId: 'first' });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.releaseCapture).not.toHaveBeenCalled();
  f.polls[2]!({ ...capture, sequence: 3, acquisitionToken: 'latest', retirementGeneration: 6 });
  await vi.advanceTimersByTimeAsync(0);
  f.polls[3]!({
    type: 'capture-abort',
    sequence: 4,
    captureId: 'first',
    terminalDeviceRelease: true,
    retirementGeneration: 5,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.client.listening).toBe(true);
  await f.client.stop(false);
  expect(f.deviceReleased).toHaveBeenCalledExactlyOnceWith('client', 'issued', {
    retirementGeneration: 6,
    acquisitionToken: 'latest',
    hardwareReleased: true,
  });
});
