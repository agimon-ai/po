import { PoProtocolError, type SessionRef } from '@agimon-ai/po-core/sessionProtocol';
import {
  bindComposerSubmitActor,
  bindSessionProtocol,
  captureComposerSubmit,
  composerSubmitBinding,
  onBeforeComposerSubmit,
  submitMessageWithAck,
} from '@agimon-ai/po-web-dashboard/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserSpeechPresenceDetector, type SpeechWorker } from '../src/dataTypes/browserSpeechPresenceDetector';
import { VoiceMediaClient } from '../src/dataTypes/voiceMediaClient';
import { readVoicePlaybackStream } from '../src/dataTypes/voicePlaybackAudio';
import type { SpeechPresenceDetector, SpeechPresenceWindow } from '../src/types/clientCaptureActivity';
import {
  VOICE_MEDIA_CONTENT_TYPE,
  VOICE_MEDIA_PLAYBACK_STATE_HEADER,
  VOICE_MEDIA_PROTOCOL_VERSION,
} from '../src/types/clientMedia';
import type {
  VoiceMediaCapabilities,
  VoiceMediaCapture,
  VoiceMediaCaptureActivity,
  VoiceMediaCaptureSpeechAnalysis,
  VoiceMediaClientEvent,
  VoiceMediaDevice,
  VoiceMediaPlayback,
  VoiceMediaPlaybackOutcome,
  VoiceMediaPlaybackResult,
  VoiceMediaTransport,
} from '../src/types/clientMedia';

const capabilities: VoiceMediaCapabilities = {
  capture: true,
  playback: true,
  captureActivity: true,
  autonomousOrchestration: true,
  playbackDucking: true,
};

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function eventually(assertion: () => void): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      if (attempt === 49) throw error;
      await Promise.resolve();
    }
  }
  assertion();
}

class FakeSpeechWorker implements SpeechWorker {
  public onmessage: ((event: { data: unknown }) => void) | null = null;
  public onerror: ((event: { message?: string }) => void) | null = null;
  public readonly messages: unknown[] = [];
  public terminated = false;

  public postMessage(message: unknown): void {
    this.messages.push(message);
  }

  public terminate(): void {
    this.terminated = true;
  }

  public reply(index: number, result?: unknown): void {
    const id = (this.messages[index] as { id: number }).id;
    this.onmessage?.({ data: { id, result } });
  }
}

class FakeDetector implements SpeechPresenceDetector {
  public readonly inputs: Uint8Array[] = [];
  public constructor(private readonly pushResult: () => Promise<readonly SpeechPresenceWindow[]>) {}
  public push(pcm: Uint8Array): Promise<readonly SpeechPresenceWindow[]> {
    this.inputs.push(new Uint8Array(pcm));
    return this.pushResult();
  }
  public readonly reset = vi.fn(async () => undefined);
  public readonly close = vi.fn(async () => undefined);
}

interface FakePlayback extends VoiceMediaPlayback {
  duck(targetGain: number, fadeMs: number, holdMs: number): void;
  stop(outcome: Extract<VoiceMediaPlaybackOutcome, 'stopped' | 'aborted'>): void;
  finish(outcome: VoiceMediaPlaybackOutcome): void;
}

class FakeDevice implements VoiceMediaDevice {
  public readonly capabilities: VoiceMediaCapabilities = { ...capabilities };
  public readonly callbacks: Array<(pcm: Uint8Array, speechAnalysis?: VoiceMediaCaptureSpeechAnalysis) => void> = [];
  public readonly captures: Array<VoiceMediaCapture & { stop: ReturnType<typeof vi.fn> }> = [];
  public readonly playbacks: FakePlayback[] = [];
  public close = vi.fn(async () => undefined);
  public detectors: SpeechPresenceDetector[] = [];
  public preparation: Promise<void> = Promise.resolve();
  public readonly prepare = vi.fn(async () => this.preparation);
  public speakError: Error | undefined;
  public createSpeechPresenceDetector(): SpeechPresenceDetector | undefined {
    return this.detectors.shift();
  }
  public async startCapture(
    onPcm: (pcm: Uint8Array, speechAnalysis?: VoiceMediaCaptureSpeechAnalysis) => void,
  ): Promise<VoiceMediaCapture> {
    this.callbacks.push(onPcm);
    const capture = { stop: vi.fn(async () => undefined) };
    this.captures.push(capture);
    return capture;
  }
  public speak(request: Extract<VoiceMediaClientEvent, { type: 'playback-start' }>): VoiceMediaPlayback {
    if (this.speakError !== undefined) throw this.speakError;
    const completion = deferred<VoiceMediaPlaybackResult>();
    let settled = false;
    const finish = (outcome: VoiceMediaPlaybackOutcome): void => {
      if (settled) return;
      settled = true;
      completion.resolve({ playbackId: request.playbackId, outcome });
    };
    const playback: FakePlayback = {
      completion: completion.promise,
      duck: vi.fn(),
      stop: vi.fn((outcome: Extract<VoiceMediaPlaybackOutcome, 'stopped' | 'aborted'>) => finish(outcome)),
      finish,
    };
    this.playbacks.push(playback);
    return playback;
  }
}

class FakeTransport implements VoiceMediaTransport {
  public readonly connectionIds: string[] = [];
  public readonly connections: Array<{ connectionId: string; capabilities: VoiceMediaCapabilities }> = [];
  public readonly capabilityRefreshes: Array<{ connectionId: string; capabilities: VoiceMediaCapabilities }> = [];
  public readonly disconnect = vi.fn(async () => undefined);
  public readonly captureStopped = vi.fn(async () => undefined);
  public readonly playbackFinished = vi.fn(async () => undefined);
  public readonly audioSends: Array<{
    connectionId: string;
    pcm: Uint8Array;
    activity?: VoiceMediaCaptureActivity;
  }> = [];
  public readonly longPolls: Array<{
    resolve(event: VoiceMediaClientEvent | undefined): void;
    reject(error: Error): void;
    aborted: boolean;
  }> = [];
  public startsEveryConnection = true;
  public captureActivityControl: 'client' | 'host' = 'client';
  public sendFailure: Error | undefined;
  public connectFailure: Error | undefined;

  public async connect(
    _clientId: string,
    connectionId: string,
    declaredCapabilities: VoiceMediaCapabilities,
  ): Promise<{ version: typeof VOICE_MEDIA_PROTOCOL_VERSION; cursor: number }> {
    this.connectionIds.push(connectionId);
    this.connections.push({ connectionId, capabilities: { ...declaredCapabilities } });
    if (this.connectFailure !== undefined) throw this.connectFailure;
    return { version: VOICE_MEDIA_PROTOCOL_VERSION, cursor: 0 };
  }
  public async refreshCapabilities(
    _clientId: string,
    connectionId: string,
    declaredCapabilities: VoiceMediaCapabilities,
  ): Promise<void> {
    this.capabilityRefreshes.push({ connectionId, capabilities: { ...declaredCapabilities } });
  }
  public nextEvent(
    _clientId: string,
    _connectionId: string,
    after: number,
    signal: AbortSignal,
  ): Promise<VoiceMediaClientEvent | undefined> {
    if (after === 0 && this.startsEveryConnection) {
      return Promise.resolve({
        sequence: 1,
        type: 'capture-start',
        captureId: `capture-${String(this.connectionIds.length)}`,
        sampleRate: 16_000,
        channels: 1,
        bitsPerSample: 16,
        configuration: { mode: 'autonomous', activityControl: this.captureActivityControl },
      });
    }
    const poll = deferred<VoiceMediaClientEvent | undefined>();
    const record = { resolve: poll.resolve, reject: poll.reject, aborted: false };
    this.longPolls.push(record);
    signal.addEventListener(
      'abort',
      () => {
        record.aborted = true;
        poll.reject(new Error('aborted'));
      },
      { once: true },
    );
    return poll.promise;
  }
  public async sendAudio(
    _clientId: string,
    connectionId: string,
    _captureId: string,
    pcm: Uint8Array,
    activity?: VoiceMediaCaptureActivity,
  ): Promise<void> {
    this.audioSends.push({ connectionId, pcm, ...(activity ? { activity: { ...activity } } : {}) });
    const failure = this.sendFailure;
    this.sendFailure = undefined;
    if (failure !== undefined) throw failure;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

async function reconnect(transport: FakeTransport): Promise<void> {
  await eventually(() => expect(transport.disconnect).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(2_000);
  await eventually(() => expect(transport.connectionIds).toHaveLength(2));
}

describe('voice media client browser recovery', () => {
  it('maintains one lease across 4096 idle polls and interrupts the last pending poll once', async () => {
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    const ready = deferred<undefined>();
    let polls = 0;
    let aborted = 0;
    transport.nextEvent = (_client, _connection, _after, signal) => {
      if (++polls <= 4096) return Promise.resolve(undefined);
      ready.resolve(undefined);
      return new Promise((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted++;
            resolve(undefined);
          },
          { once: true },
        ),
      );
    };
    client.start();
    await ready.promise;
    await Promise.all([client.stop(), client.stop()]);
    expect(aborted).toBe(1);
    expect(transport.connectionIds).toHaveLength(1);
    expect(transport.disconnect).toHaveBeenCalledOnce();
    expect(device.close).toHaveBeenCalledOnce();
  });

  it('preserves a full PCM budget in order behind a stalled upload', async () => {
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    const release = deferred<undefined>();
    const send = vi.spyOn(transport, 'sendAudio').mockImplementationOnce(() => release.promise);
    client.start();
    await client.waitForListening();
    try {
      const chunk = new Uint8Array(64 * 1024);
      device.callbacks[0](chunk);
      await eventually(() => expect(send).toHaveBeenCalledOnce());
      for (let i = 1; i < 32; i += 1) {
        chunk[0] = i;
        device.callbacks[0](chunk);
      }
      expect(send).toHaveBeenCalledOnce();
      release.resolve(undefined);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(32));
      expect(send.mock.calls.map((call) => call[3][0])).toEqual(Array.from({ length: 32 }, (_, i) => i));
    } finally {
      release.resolve(undefined);
      await client.stop();
    }
  });

  it('counts in-flight PCM against the capture budget and rejects two bytes over', async () => {
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    const gate = deferred<void>();
    const send = vi.spyOn(transport, 'sendAudio').mockImplementationOnce(() => gate.promise);
    client.start();
    await client.waitForListening();
    try {
      const pcm = new Uint8Array(64 * 1024);
      device.callbacks[0](pcm);
      await eventually(() => expect(send).toHaveBeenCalledOnce());
      for (let i = 1; i < 32; i++) device.callbacks[0](pcm);
      expect(transport.captureStopped).not.toHaveBeenCalled();
      device.callbacks[0](new Uint8Array(2));
      await eventually(() => expect(transport.captureStopped).toHaveBeenCalledOnce());
      expect(send).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await client.stop();
    }
  });

  it('interrupts capture startup and releases a non-cooperative late device', async () => {
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const gate = deferred<VoiceMediaCapture>();
    const start = vi.spyOn(device, 'startCapture').mockImplementation(() => gate.promise);
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await eventually(() => expect(start).toHaveBeenCalledOnce());
    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    const stopping = client.stop();
    await eventually(() => expect(transport.longPolls[0]?.aborted).toBe(true));
    expect(transport.disconnect).not.toHaveBeenCalled();
    const stop = vi.fn(async () => undefined);
    gate.resolve({ stop });
    await stopping;
    await eventually(() => expect(stop).toHaveBeenCalledOnce());
    expect(client.listening).toBe(false);
    expect(transport.disconnect).toHaveBeenCalledOnce();
  });

  it('rejects a single PCM buffer larger than the entire capture budget', async () => {
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await client.waitForListening();
    try {
      device.callbacks[0](new Uint8Array(2 * 1024 * 1024 + 2));
      await eventually(() => expect(transport.captureStopped).toHaveBeenCalledOnce());
      expect(transport.audioSends).toHaveLength(0);
    } finally {
      await client.stop();
    }
  });
  it('bounds queued PCM and finalizes capture on overload', async () => {
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await client.waitForListening();
    const chunk = new Uint8Array(64 * 1024);
    for (let index = 0; index < 33; index += 1) device.callbacks[0](chunk);
    await eventually(() => expect(device.captures[0].stop).toHaveBeenCalled());
    await eventually(() => expect(transport.captureStopped).toHaveBeenCalled());
    expect(transport.captureStopped).toHaveBeenCalledWith(
      'client',
      'connection:1',
      'capture-1',
      expect.stringContaining('queue exceeded'),
    );
    expect(transport.audioSends).toHaveLength(0);
    await client.stop();
  });

  it('waits for the host-requested stop to be acknowledged before a manual stop disconnects', async () => {
    const transport = new FakeTransport();
    const acknowledged = deferred<undefined>();
    transport.captureStopped.mockImplementationOnce(() => acknowledged.promise);
    const client = new VoiceMediaClient('client', 'connection', transport, new FakeDevice());
    client.start();
    await client.waitForListening();
    let ended = false;
    void client.waitForCaptureEnd().then(() => {
      ended = true;
    });
    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    transport.longPolls[0].resolve({ sequence: 2, type: 'capture-stop', captureId: 'capture-1' });
    await eventually(() =>
      expect(transport.captureStopped).toHaveBeenCalledWith('client', 'connection:1', 'capture-1'),
    );
    expect(ended).toBe(false);
    acknowledged.resolve(undefined);
    await eventually(() => expect(ended).toBe(true));
    await client.stop();
  });
  it('preconnects a realtime-only global lease without preparing or opening PCM devices', async () => {
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    const startCapture = vi.fn();
    const speak = vi.fn();
    const device: VoiceMediaDevice = {
      capabilities: {
        capture: false,
        playback: false,
        captureActivity: false,
        autonomousOrchestration: false,
        realtime: true,
      },
      startCapture,
      speak,
      close: vi.fn(async () => undefined),
    };
    const client = new VoiceMediaClient('client', 'connection', transport, device);

    client.start();
    await eventually(() => expect(transport.longPolls).toHaveLength(1));

    expect(transport.connections).toEqual([{ connectionId: 'connection:1', capabilities: device.capabilities }]);
    expect(startCapture).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect(transport.audioSends).toHaveLength(0);
    expect(transport.capabilityRefreshes).toHaveLength(0);
    await client.stop(false);
  });

  it('reports a competing browser lease instead of appearing connected', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.connectFailure = Object.assign(new Error('Another client owns voice media for this session.'), {
      status: 409,
    });
    const states: string[] = [];
    const client = new VoiceMediaClient('client', 'connection', transport, new FakeDevice(), (state) =>
      states.push(state),
    );

    client.start();
    await eventually(() => expect(states).toContain('conflict'));

    expect(states.slice(0, 2)).toEqual(['connecting', 'conflict']);
    await client.stop();
    expect(states.at(-1)).toBe('disconnected');
  });

  it('preserves canonical ownership refusals and stays in standby without reconnect pingpong', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const conflict = {
      code: 'VOICE_OWNERSHIP_CONFLICT',
      owner: {
        deviceId: 'device-a',
        instanceId: 'new-tab',
        connectionId: 'new-lease',
        generation: 8,
        deviceName: 'Laptop',
      },
    };
    const failure = Object.assign(new Error('Standby'), { status: 409, standby: true, conflict });
    transport.connectFailure = failure;
    const report = vi.fn();
    const client = new VoiceMediaClient('old-tab', 'connection', transport, new FakeDevice(), report);
    client.start();
    await eventually(() => expect(report).toHaveBeenCalledWith('conflict', failure));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.connectionIds).toHaveLength(1);
    await expect(client.waitForConnection()).rejects.toBe(failure);
    await client.stop();
  });

  it('does not retry an unstructured 409 without explicit action', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.connectFailure = Object.assign(new Error('held'), { status: 409 });
    const client = new VoiceMediaClient('client', 'connection', transport, new FakeDevice());
    client.start();
    await vi.advanceTimersByTimeAsync(60000);
    expect(transport.connectionIds).toHaveLength(1);
    await expect(client.waitForConnection()).rejects.toBe(transport.connectFailure);
    await client.stop();
  });

  it('fences the lease when an upload gets a 409', async () => {
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const detector = new FakeDetector(() => Promise.resolve([]));
    device.detectors.push(detector, detector);
    transport.sendFailure = Object.assign(new Error('Voice capture is not active.'), { status: 409 });
    const states: string[] = [];
    const client = new VoiceMediaClient('client', 'connection', transport, device, (state) => states.push(state));
    try {
      client.start();
      await eventually(() => expect(transport.longPolls).toHaveLength(1));
      device.callbacks[0]!(new Uint8Array([1, 2]));
      await eventually(() => expect(detector.reset).toHaveBeenCalledOnce());
      await eventually(() => expect(transport.disconnect).toHaveBeenCalledOnce());
      expect(device.captures[0]?.stop).toHaveBeenCalledOnce();
      expect(device.close).toHaveBeenCalledOnce();
      expect(transport.captureStopped).not.toHaveBeenCalled();
      expect(states).toContain('conflict');
      device.callbacks[0]!(new Uint8Array([9, 9]));
      expect(transport.audioSends).toHaveLength(1);
    } finally {
      await client.stop();
    }
  });

  it('keeps the connection when a capture-abort overtakes a queued upload', async () => {
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const inference = deferred<readonly SpeechPresenceWindow[]>();
    const detector = new FakeDetector(() => inference.promise);
    device.detectors.push(detector);
    transport.sendFailure = Object.assign(new Error('Voice capture is not active.'), { status: 409 });
    const states: string[] = [];
    const client = new VoiceMediaClient('client', 'connection', transport, device, (state) => states.push(state));
    try {
      client.start();
      await eventually(() => expect(transport.longPolls).toHaveLength(1));
      device.callbacks[0]!(new Uint8Array([1, 2]));
      await eventually(() => expect(detector.inputs).toHaveLength(1));
      transport.longPolls[0]!.resolve({ sequence: 2, type: 'capture-abort', captureId: 'capture-1' });
      await eventually(() => expect(device.captures[0]?.stop).toHaveBeenCalled());
      inference.resolve([]);
      await eventually(() => expect(transport.longPolls).toHaveLength(2));
      expect(transport.audioSends).toHaveLength(0);
      expect(transport.disconnect).not.toHaveBeenCalled();
      expect(device.close).toHaveBeenCalledOnce();
      expect(transport.captureStopped).not.toHaveBeenCalled();
      expect(states).not.toContain('conflict');
    } finally {
      inference.resolve([]);
      await client.stop();
    }
  });

  it('fails closed when a 409 arrives after connecting', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    const states: string[] = [];
    const client = new VoiceMediaClient('client', 'connection', transport, new FakeDevice(), (state) =>
      states.push(state),
    );
    try {
      client.start();
      await eventually(() => expect(transport.longPolls).toHaveLength(1));
      transport.longPolls[0]!.reject(Object.assign(new Error('stale'), { status: 409 }));
      await vi.advanceTimersByTimeAsync(60000);
      expect(transport.connectionIds).toHaveLength(1);
      expect(states).toContain('conflict');
    } finally {
      await client.stop();
    }
  });

  it('registers baseline media and consumes capture while optional preparation is pending', async () => {
    const preparation = deferred<void>();
    const transport = new FakeTransport();
    transport.captureActivityControl = 'host';
    const device = new FakeDevice();
    device.capabilities.captureActivity = false;
    device.capabilities.autonomousOrchestration = false;
    device.preparation = preparation.promise;
    const client = new VoiceMediaClient('client', 'connection', transport, device);

    client.start();
    await eventually(() => expect(device.callbacks).toHaveLength(1));

    expect(transport.connections).toEqual([
      {
        connectionId: 'connection:1',
        capabilities: { ...capabilities, captureActivity: false, autonomousOrchestration: false },
      },
    ]);
    expect(transport.capabilityRefreshes).toHaveLength(0);

    device.capabilities.captureActivity = true;
    device.capabilities.autonomousOrchestration = true;
    preparation.resolve(undefined);
    await eventually(() => expect(transport.capabilityRefreshes).toHaveLength(1));
    expect(transport.capabilityRefreshes[0]).toEqual({ connectionId: 'connection:1', capabilities });

    await client.stop();
  });

  it('stops without waiting for optional preparation or refreshing a stale connection', async () => {
    const preparation = deferred<void>();
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    const device = new FakeDevice();
    device.preparation = preparation.promise;
    const states: string[] = [];
    const client = new VoiceMediaClient('client', 'connection', transport, device, (state) => states.push(state));

    client.start();
    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    await expect(client.stop(false)).resolves.toBeUndefined();

    expect(device.close).not.toHaveBeenCalled();
    expect(transport.connectionIds).toEqual(['connection:1']);
    expect(transport.disconnect).toHaveBeenCalledOnce();
    expect(states).toEqual(['connecting', 'connected', 'disconnected']);

    preparation.resolve(undefined);
    await Promise.resolve();
    await Promise.resolve();
    expect(transport.capabilityRefreshes).toHaveLength(0);
    expect(transport.connectionIds).toEqual(['connection:1']);
  });

  it.each(['detector', 'sendAudio'] as const)(
    '%s rejection tears down once and reconnects with a distinct bounded identity',
    async (failureSource) => {
      vi.useFakeTimers();
      const transport = new FakeTransport();
      const device = new FakeDevice();
      const failure = new Error(`${failureSource} failed`);
      device.detectors.push(
        new FakeDetector(() => (failureSource === 'detector' ? Promise.reject(failure) : Promise.resolve([]))),
      );
      if (failureSource === 'sendAudio') transport.sendFailure = failure;
      const client = new VoiceMediaClient('client', 'x'.repeat(250), transport, device);
      client.start();
      await eventually(() => expect(device.callbacks).toHaveLength(1));

      device.callbacks[0]!(new Uint8Array([1, 2]));
      await eventually(() => expect(device.captures[0]?.stop).toHaveBeenCalledOnce());
      await reconnect(transport);

      expect(transport.captureStopped).toHaveBeenCalledTimes(1);
      expect(transport.connectionIds[0]).not.toBe(transport.connectionIds[1]);
      expect(transport.connectionIds.every((id) => id.length <= 200)).toBe(true);
      await client.stop();
    },
  );

  it('uses a new identity after disconnect failure', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.disconnect.mockRejectedValueOnce(new Error('disconnect failed'));
    const device = new FakeDevice();
    device.detectors.push(new FakeDetector(() => Promise.resolve([])));
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    transport.longPolls[0]!.reject(new Error('connection lost'));

    await reconnect(transport);
    expect(transport.connectionIds).toEqual(['connection:1', 'connection:2']);
    await client.stop();
  });

  it('isolates stale PCM callbacks after recovery', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.sendFailure = new Error('upload failed');
    const device = new FakeDevice();
    device.detectors.push(new FakeDetector(() => Promise.resolve([])), new FakeDetector(() => Promise.resolve([])));
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await eventually(() => expect(device.callbacks).toHaveLength(1));
    const staleCallback = device.callbacks[0]!;
    staleCallback(new Uint8Array([1, 1]));
    await reconnect(transport);
    await eventually(() => expect(device.callbacks).toHaveLength(2));

    staleCallback(new Uint8Array([2, 2]));
    device.callbacks[1]!(new Uint8Array([3, 3]));
    await eventually(() => expect(transport.audioSends).toHaveLength(2));
    expect(transport.audioSends[1]?.pcm).toEqual(new Uint8Array([3, 3]));
    await client.stop();
  });

  it('acknowledges capture stop when trailing speech detection stalls', async () => {
    vi.useFakeTimers();
    const worker = new FakeSpeechWorker();
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const detector = new BrowserSpeechPresenceDetector(
      worker,
      () => {
        device.capabilities.captureActivity = false;
        device.capabilities.autonomousOrchestration = false;
      },
      25,
    );
    const initialized = detector.initialize('/silero.onnx');
    await Promise.resolve();
    worker.reply(0, true);
    await initialized;
    device.detectors.push(detector);
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await eventually(() => expect(device.callbacks).toHaveLength(1));

    device.callbacks[0]!(new Uint8Array([1, 1]));
    await eventually(() => expect(worker.messages).toHaveLength(2));
    worker.reply(1, []);
    await eventually(() => expect(transport.audioSends).toHaveLength(1));

    device.callbacks[0]!(new Uint8Array([2, 2]));
    await eventually(() => expect(worker.messages).toHaveLength(3));
    await vi.advanceTimersByTimeAsync(25);
    await eventually(() => expect(transport.audioSends).toHaveLength(2));
    expect(transport.captureStopped).not.toHaveBeenCalled();
    expect(transport.capabilityRefreshes).toHaveLength(0);

    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    transport.longPolls[0]!.resolve({ sequence: 2, type: 'capture-stop', captureId: 'capture-1' });
    await eventually(() => expect(transport.captureStopped).toHaveBeenCalledOnce());

    expect(transport.audioSends.map(({ pcm }) => [...pcm])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect(transport.captureStopped).toHaveBeenCalledWith('client', 'connection:1', 'capture-1');
    expect(transport.capabilityRefreshes).toEqual([
      {
        connectionId: 'connection:1',
        capabilities: { ...capabilities, captureActivity: false, autonomousOrchestration: false },
      },
    ]);
    expect(device.close).toHaveBeenCalledOnce();
    expect(worker.terminated).toBe(true);

    await eventually(() => expect(transport.longPolls).toHaveLength(2));
    transport.longPolls[1]!.resolve({
      sequence: 3,
      type: 'capture-start',
      captureId: 'capture-2',
      sampleRate: 16_000,
      channels: 1,
      bitsPerSample: 16,
      configuration: { mode: 'autonomous', activityControl: 'host' },
    });
    await eventually(() => expect(device.callbacks).toHaveLength(2));
    device.callbacks[1]!(new Uint8Array([3, 3]));
    await eventually(() => expect(transport.audioSends).toHaveLength(3));
    await eventually(() => expect(transport.longPolls).toHaveLength(3));
    transport.longPolls[2]!.resolve({ sequence: 4, type: 'capture-stop', captureId: 'capture-2' });
    await eventually(() => expect(transport.captureStopped).toHaveBeenCalledTimes(2));
    expect(transport.captureStopped).toHaveBeenLastCalledWith('client', 'connection:1', 'capture-2');

    await client.stop();
  });

  it('does not let a stale asynchronous detector reply upload after recovery', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const staleInference = deferred<readonly SpeechPresenceWindow[]>();
    const device = new FakeDevice();
    device.detectors.push(new FakeDetector(() => staleInference.promise), new FakeDetector(() => Promise.resolve([])));
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await eventually(() => expect(device.callbacks).toHaveLength(1));
    device.callbacks[0]!(new Uint8Array([1, 1]));
    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    transport.longPolls[0]!.reject(new Error('connection lost'));

    await reconnect(transport);
    await eventually(() => expect(device.callbacks).toHaveLength(2));
    staleInference.resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(transport.audioSends).toHaveLength(0);
    device.callbacks[1]!(new Uint8Array([2, 2]));
    await eventually(() => expect(transport.audioSends).toHaveLength(1));
    expect(transport.audioSends[0]?.connectionId).toBe('connection:2');
    await client.stop();
  });

  it.each([false, true])('recovers a failed result POST only for its own lease (stale=%s)', async (stale) => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    const post = deferred<undefined>();
    transport.playbackFinished.mockImplementationOnce(() => post.promise);
    const device = new FakeDevice();
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    transport.longPolls[0]!.resolve({ sequence: 1, type: 'playback-start', playbackId: 'p', text: 'Narration' });
    await eventually(() => expect(device.playbacks).toHaveLength(1));
    device.playbacks[0]!.finish('completed');
    await eventually(() => expect(transport.playbackFinished).toHaveBeenCalledOnce());
    await eventually(() => expect(transport.longPolls).toHaveLength(2));
    if (stale) {
      transport.longPolls[1]!.reject(new Error('connection lost'));
      await reconnect(transport);
    }
    post.reject(new Error('result POST failed'));
    if (!stale) await reconnect(transport);
    else {
      await vi.advanceTimersByTimeAsync(4_000);
      expect(transport.connectionIds).toHaveLength(2);
      expect(transport.disconnect).toHaveBeenCalledTimes(1);
    }
    await client.stop();
  });

  it.each(['completed', 'failed', 'aborted'] as const)(
    'plays before seal and settles once without replay: %s',
    async (outcome) => {
      const transport = new FakeTransport();
      transport.startsEveryConnection = false;
      const device = new FakeDevice();
      device.capabilities.streamedPlayback = true;
      const tail = deferred<Response>();
      const pcm = (value: number) =>
        new Response(Uint8Array.of(value, 0), { headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE } });
      const seal = new Response(null, { status: 204, headers: { [VOICE_MEDIA_PLAYBACK_STATE_HEADER]: 'sealed' } });
      const poll = vi
        .fn(async () => seal)
        .mockResolvedValueOnce(pcm(1))
        .mockReturnValueOnce(tail.promise);
      const receivePlaybackAudio = vi.fn();
      const receivePlaybackAudioStream = vi.fn(
        (_client: string, _connection: string, _id: string, signal: AbortSignal) =>
          readVoicePlaybackStream(signal, poll, 0),
      );
      Object.assign(transport, { receivePlaybackAudio, receivePlaybackAudioStream });
      const played: number[] = [];
      const speak = vi.spyOn(device, 'speak');
      const speakStream: VoiceMediaDevice['speakStream'] = (request, stream) => {
        const result = deferred<VoiceMediaPlaybackResult>();
        const consume = async () => {
          for await (const chunk of stream) played.push(...chunk);
          result.resolve({ playbackId: request.playbackId, outcome: 'completed' });
        };
        void consume().catch(result.reject);
        return {
          completion: result.promise,
          stop: (reason) => result.resolve({ playbackId: request.playbackId, outcome: reason }),
        };
      };
      Object.assign(device, { speakStream });
      const client = new VoiceMediaClient('client', 'connection', transport, device);
      client.start();
      await eventually(() => expect(transport.longPolls).toHaveLength(1));
      transport.longPolls[0]!.resolve({
        sequence: 1,
        type: 'playback-start',
        playbackId: 'p',
        text: 'Speech',
        delivery: 'streamed',
      });
      await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(2));
      expect(played).toEqual([1, 0]);
      expect(transport.playbackFinished).not.toHaveBeenCalled();
      if (outcome === 'aborted') {
        transport.longPolls[1]!.resolve({ sequence: 2, type: 'playback-abort', playbackId: 'p' });
        await eventually(() => expect(receivePlaybackAudioStream.mock.calls[0]![3].aborted).toBe(true));
      }
      tail.resolve(outcome === 'failed' ? new Response(null, { status: 500 }) : pcm(2));
      await vi.waitFor(() => expect(transport.playbackFinished).toHaveBeenCalledOnce());
      expect(transport.playbackFinished).toHaveBeenCalledWith(
        'client',
        'connection:1',
        expect.objectContaining({ playbackId: 'p', outcome }),
      );
      await client.stop();
      expect(played).toEqual(outcome === 'completed' ? [1, 0, 2, 0] : [1, 0]);
      expect(receivePlaybackAudioStream).toHaveBeenCalledOnce();
      expect(receivePlaybackAudio).not.toHaveBeenCalled();
      expect(speak).not.toHaveBeenCalled();
      expect(transport.playbackFinished).toHaveBeenCalledOnce();
    },
  );

  it('suppresses only the captured Live speaking interval, without sending provider controls', async () => {
    const transport = Object.assign(new FakeTransport(), {
      realtimeNegotiate: vi.fn(),
      realtimeEvent: vi.fn(),
      realtimeState: vi.fn(async () => undefined),
    });
    transport.startsEveryConnection = false;
    const session = {
      start: async () => undefined,
      close: vi.fn(),
      interruptSpeech: vi.fn(),
      mute: vi.fn(),
      send: vi.fn(),
    };
    const factory = vi.fn((_options: import('../src/types/realtime').BrowserRealtimeOptions) => session);
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      undefined,
      factory,
    );
    const owner = { actorId: 'person' };
    client.start(owner);
    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    transport.longPolls[0]!.resolve({ sequence: 1, type: 'realtime-start', activationId: 'activation' });
    await eventually(() => expect(factory).toHaveBeenCalledOnce());
    const speaking = (value: boolean) =>
      factory.mock.calls[0]![0].onState({ connection: 'connected', listening: false, muted: false, speaking: value });
    const input = { actorId: 'person', clientRequestId: 'one', submissionKind: 'ordinary_submit' };
    speaking(true);
    const first = client.capturePlayback(owner, input);
    speaking(false);
    speaking(true);
    first?.();
    expect(session.interruptSpeech).not.toHaveBeenCalled();
    client.capturePlayback(owner, { ...input, clientRequestId: 'two' })?.();
    expect(session.interruptSpeech).toHaveBeenCalledOnce();
    expect(session.send).not.toHaveBeenCalled();
    expect(session.close).not.toHaveBeenCalled();
    await client.stop();
  });

  async function play(transport: FakeTransport, device: FakeDevice, sequence: number) {
    await eventually(() => expect(transport.longPolls).toHaveLength(sequence));
    transport.longPolls[sequence - 1]!.resolve({
      sequence,
      type: 'playback-start',
      playbackId: 'same-id',
      text: 'Narration',
    });
    await eventually(() => expect(device.playbacks).toHaveLength(sequence));
  }

  it.each(['matching', 'replaced'])('reconciles a lost prompt acknowledgement against %s playback', async (route) => {
    const sessionId = 'voice-recovery';
    const actorId = 'person';
    const clientRequestId = 'request';
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    const device = new FakeDevice();
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    const releaseActor = bindComposerSubmitActor(sessionId, actorId);
    const owner = composerSubmitBinding(sessionId);
    const capture = vi.fn((input: Parameters<typeof captureComposerSubmit>[0]) => client.capturePlayback(owner, input));
    const unsubscribe = onBeforeComposerSubmit(capture);
    const prompt = vi.fn().mockRejectedValue(new PoProtocolError({ code: 'disconnected', message: 'lost' }));
    const steer = vi.fn();
    const lookup = vi.fn(async () => {
      if (route === 'replaced') await play(transport, device, 2);
      return { status: 'admitted', intent: 'ordinary_prompt', clientRequestId, receiptId: 'receipt' } as const;
    });
    const unbind = bindSessionProtocol(sessionId, { prompt, steer } as unknown as SessionRef, vi.fn(), lookup);
    try {
      client.start(owner);
      await play(transport, device, 1);
      const accept = captureComposerSubmit({ sessionId, actorId, clientRequestId, submissionKind: 'ordinary_submit' });
      expect(capture.mock.results[0]?.value).toBeTypeOf('function');
      const playback = device.playbacks[0]!;
      let stoppedAt = Number.NaN;
      vi.mocked(playback.stop).mockImplementation((outcome) => {
        stoppedAt = performance.now();
        playback.finish(outcome);
      });
      let acceptedAt = Number.NaN;
      const accepted = vi.fn(() => {
        acceptedAt = performance.now();
        accept();
      });
      expect(await submitMessageWithAck('hello', [], sessionId, clientRequestId, accepted)).toBe(true);
      expect(prompt).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ requestId: clientRequestId, waitFor: 'accepted' }),
      );
      expect(steer).not.toHaveBeenCalled();
      expect(lookup).toHaveBeenCalledExactlyOnceWith(clientRequestId);
      expect(accepted).toHaveBeenCalledExactlyOnceWith('receipt');
      if (route === 'matching') {
        expect(device.playbacks[0]!.stop).toHaveBeenCalledExactlyOnceWith('stopped');
        expect(stoppedAt - acceptedAt).toBeGreaterThanOrEqual(0);
        expect(stoppedAt - acceptedAt).toBeLessThan(250);
      } else {
        expect(device.playbacks[1]!.stop).not.toHaveBeenCalled();
      }
    } finally {
      unbind();
      unsubscribe();
      releaseActor();
      await client.stop();
    }
  });

  it('captures only ordinary output and consumes an accepted send synchronously once, never its replacement', async () => {
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    const device = new FakeDevice();
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    const owner = { actorId: 'person' };
    client.start(owner);
    const input = { actorId: 'person', clientRequestId: 'request', submissionKind: 'ordinary_submit' };
    await play(transport, device, 1);
    const old = client.capturePlayback(owner, input);
    expect(old).toBeDefined();
    await play(transport, device, 2);
    old?.();
    expect(client.capturePlayback({ ...owner }, input)).toBeUndefined();
    expect(client.capturePlayback(undefined, input)).toBeUndefined();
    expect(client.capturePlayback(owner, { ...input, actorId: 'other' })).toBeUndefined();
    expect(client.capturePlayback(owner, { ...input, submissionKind: 'explicit_queue' })).toBeUndefined();
    const accepted = client.capturePlayback(owner, { ...input, clientRequestId: 'second' });
    expect(device.playbacks[1]!.stop).not.toHaveBeenCalled();
    accepted?.();
    accepted?.();
    expect(device.playbacks[1]!.stop).toHaveBeenCalledExactlyOnceWith('stopped');
    await client.stop();
  });

  it('acknowledges unavailable remote playback instead of leaving the host narrating', async () => {
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    const device = new FakeDevice();
    device.speakError = new Error('browser playback unavailable');
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    transport.longPolls[0]!.resolve({
      sequence: 1,
      type: 'playback-start',
      playbackId: 'unavailable-playback',
      text: 'Narration cannot play here.',
    });

    await eventually(() => expect(transport.playbackFinished).toHaveBeenCalledOnce());

    expect(transport.playbackFinished).toHaveBeenCalledWith('client', 'connection:1', {
      playbackId: 'unavailable-playback',
      outcome: 'failed',
      error: 'Error: browser playback unavailable',
    });
    expect(transport.disconnect).not.toHaveBeenCalled();
    await client.stop();
  });
  it('clean stop aborts the long poll and disconnects exactly once', async () => {
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    const device = new FakeDevice();
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await eventually(() => expect(transport.longPolls).toHaveLength(1));

    await expect(client.stop()).resolves.toBeUndefined();
    expect(transport.longPolls[0]?.aborted).toBe(true);
    expect(transport.disconnect).toHaveBeenCalledOnce();
    expect(device.close).toHaveBeenCalledOnce();
  });

  it('never ducks playback from classifier cues before the host attributes the speaker', async () => {
    const transport = new FakeTransport();
    const device = new FakeDevice();
    const windows: SpeechPresenceWindow[][] = [
      [],
      [{ speech: true, sampleCount: 1_600 }],
      [{ speech: true, sampleCount: 1_600 }],
      [{ speech: true, sampleCount: 1_600 }],
      [{ speech: true, sampleCount: 1_600 }],
      [{ speech: false, sampleCount: 1_600 }],
    ];
    const detector = new FakeDetector(async () => windows.shift() ?? []);
    device.detectors.push(detector);
    const client = new VoiceMediaClient('client', 'connection', transport, device);
    client.start();
    await eventually(() => expect(device.callbacks).toHaveLength(1));

    const pcm = new Uint8Array(3_200);
    device.callbacks[0]!(pcm);
    await eventually(() => expect(transport.audioSends).toHaveLength(1));
    expect(transport.audioSends[0]?.activity).toMatchObject({ epoch: 0, classifiedSpeechMs: 0 });
    await eventually(() => expect(transport.longPolls).toHaveLength(1));
    transport.longPolls[0]!.resolve({
      sequence: 2,
      type: 'playback-start',
      playbackId: 'playback-1',
      text: 'Narration in progress',
    });
    await eventually(() => expect(device.playbacks).toHaveLength(1));

    const residualPcm = new Uint8Array(3_200).fill(7);
    for (let index = 0; index < 4; index += 1)
      device.callbacks[0]!(pcm, {
        speechPcm: residualPcm,
        echoReferenceActive: true,
        echoDiscriminated: true,
      });
    await eventually(() => expect(transport.audioSends).toHaveLength(5));
    expect(device.playbacks[0]?.duck).not.toHaveBeenCalled();
    expect(device.playbacks[0]?.stop).not.toHaveBeenCalled();
    expect(detector.inputs[4]).toEqual(residualPcm);
    expect(transport.audioSends[4]?.pcm).toEqual(pcm);
    expect(transport.audioSends[4]?.activity).toMatchObject({
      epoch: 1,
      classifiedSpeechMs: 400,
      echoDiscriminatedSpeechMs: 300,
    });

    device.playbacks[0]!.finish('completed');
    await eventually(() => expect(transport.playbackFinished).toHaveBeenCalledOnce());
    await eventually(() => expect(detector.reset).toHaveBeenCalledTimes(2));
    device.callbacks[0]!(pcm);
    await eventually(() => expect(transport.audioSends).toHaveLength(6));
    expect(transport.audioSends[5]?.activity).toMatchObject({ epoch: 2, classifiedSpeechMs: 0 });

    await client.stop();
  });
});

it('returns the successful suffixed connection attempt for explicit activation', async () => {
  const transport = new FakeTransport();
  transport.startsEveryConnection = false;
  const client = new VoiceMediaClient('requester', 'page-base', transport, new FakeDevice());
  const connected = client.waitForConnection();
  client.start();
  try {
    await expect(connected).resolves.toEqual({ clientId: 'requester', connectionId: 'page-base:1' });
    await expect(client.waitForConnection()).resolves.toEqual({ clientId: 'requester', connectionId: 'page-base:1' });
  } finally {
    await client.stop();
  }
});

it('uses the host-issued media lease instead of the attempt nonce for polling and teardown', async () => {
  const transport = new FakeTransport();
  transport.connect = async () => ({ version: VOICE_MEDIA_PROTOCOL_VERSION, cursor: 0, mediaConnectionId: 'issued' });
  const poll = vi.spyOn(transport, 'nextEvent');
  const client = new VoiceMediaClient('client', 'nonce', transport, new FakeDevice());
  client.start();
  try {
    await expect(client.waitForConnection()).resolves.toEqual({ clientId: 'client', connectionId: 'issued' });
    await eventually(() => expect(poll.mock.calls[0]?.[1]).toBe('issued'));
  } finally {
    await client.stop();
  }
  expect(transport.disconnect).toHaveBeenCalledWith('client', 'issued');
});

describe('VoiceMediaClient capability refresh failure handling', () => {
  it('reports sanitized diagnostics on transient refresh failure without disrupting the connection or dropping confirmed capabilities', async () => {
    const sentinel = 'SENTINEL_REFRESH_SECRET_7c1d';
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    const refresh = deferred<void>();
    let refreshCalls = 0;
    transport.refreshCapabilities = vi.fn(async (_clientId, connectionId, declared) => {
      refreshCalls += 1;
      transport.capabilityRefreshes.push({ connectionId, capabilities: { ...declared } });
      if (refreshCalls === 1) return refresh.promise;
    });
    const device = new FakeDevice();
    const preparation = deferred<void>();
    device.preparation = preparation.promise;
    const states: string[] = [];
    const diagnostics: unknown[] = [];
    const client = new VoiceMediaClient(
      `client-${sentinel}`,
      `conn-${sentinel}`,
      transport,
      device,
      (state) => states.push(state),
      undefined,
      undefined,
      undefined,
      undefined,
      (diagnostic) => {
        diagnostics.push(diagnostic);
        throw new Error(`diagnostic sink threw ${sentinel}`);
      },
    );
    client.start();
    try {
      await expect(client.waitForConnection()).resolves.toEqual({
        clientId: `client-${sentinel}`,
        connectionId: `conn-${sentinel}:1`,
      });
      // Flip capabilities during preparation so refreshCapabilities runs.
      device.capabilities.captureActivity = false;
      preparation.resolve();
      await eventually(() => expect(transport.capabilityRefreshes).toHaveLength(1));

      refresh.reject(new Error(`transient network failure ${sentinel}`));
      await eventually(() => expect(diagnostics).toHaveLength(1));

      expect(diagnostics).toEqual([
        {
          code: 'capability_refresh_failed',
          owner: 'voiceMediaClient',
          stage: 'prepare_capabilities',
        },
      ]);
      expect(JSON.stringify(diagnostics)).not.toContain(sentinel);
      expect(states).toEqual(['connecting', 'connected']);
      expect(transport.connectionIds).toHaveLength(1);
      expect(refreshCalls).toBe(1);

      // Because confirmed #advertisedCapabilities was retained, a subsequent capture stop reconciles again.
      transport.longPolls[0]?.resolve({
        sequence: 1,
        type: 'capture-start',
        captureId: 'capture-reconcile',
        sampleRate: 16_000,
        channels: 1,
        bitsPerSample: 16,
        configuration: { mode: 'autonomous', activityControl: 'client' },
      });
      await eventually(() => expect(device.captures).toHaveLength(1));
      await eventually(() => expect(transport.longPolls).toHaveLength(2));
      transport.longPolls[1]?.resolve({
        sequence: 2,
        type: 'capture-stop',
        captureId: 'capture-reconcile',
      });
      await eventually(() => expect(refreshCalls).toBe(2));
      expect(states).toEqual(['connecting', 'connected']);
    } finally {
      await client.stop();
    }
  });

  it('fails the active attempt on a 409 conflict during capability refresh', async () => {
    const transport = new FakeTransport();
    transport.startsEveryConnection = false;
    transport.refreshCapabilities = vi.fn(async () => {
      throw Object.assign(new Error('Displaced media lease'), { status: 409 });
    });
    const device = new FakeDevice();
    const preparation = deferred<void>();
    device.preparation = preparation.promise;
    const states: string[] = [];
    const diagnostics: unknown[] = [];
    const client = new VoiceMediaClient(
      'client',
      'conn',
      transport,
      device,
      (state) => states.push(state),
      undefined,
      undefined,
      undefined,
      undefined,
      (diagnostic) => diagnostics.push(diagnostic),
    );
    client.start();
    try {
      await client.waitForConnection();
      device.capabilities.captureActivity = false;
      preparation.resolve();
      await eventually(() => expect(states).toContain('conflict'));
      expect(diagnostics).toHaveLength(0);
    } finally {
      await client.stop();
    }
  });

  it('fences late capability refresh conflict and transient failures against stale connections', async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      transport.startsEveryConnection = false;
      const staleRefresh = deferred<void>();
      const staleAttempt = deferred<void>();
      let refreshCount = 0;
      transport.refreshCapabilities = vi.fn(async (_clientId, connectionId, declared) => {
        refreshCount += 1;
        transport.capabilityRefreshes.push({ connectionId, capabilities: { ...declared } });
        if (refreshCount === 1) return staleRefresh.promise;
      });
      const device = new FakeDevice();
      device.prepare.mockImplementationOnce(() => staleAttempt.promise);
      const states: string[] = [];
      const diagnostics: unknown[] = [];
      const client = new VoiceMediaClient(
        'client',
        'conn',
        transport,
        device,
        (state) => states.push(state),
        undefined,
        undefined,
        undefined,
        undefined,
        (diagnostic) => diagnostics.push(diagnostic),
      );
      client.start();
      await eventually(() => expect(transport.connectionIds).toEqual(['conn:1']));
      // Start refresh on conn:1 and keep it pending.
      device.capabilities.captureActivity = false;
      staleAttempt.resolve();
      await eventually(() => expect(refreshCount).toBe(1));

      // Drop conn:1 with a non-conflict error so conn:2 becomes the active connection.
      transport.longPolls[0]?.reject(new Error('temporary disconnect'));
      await vi.advanceTimersByTimeAsync(2_000);
      await eventually(() => expect(transport.connectionIds).toEqual(['conn:1', 'conn:2']));

      // Late 409 conflict from conn:1 must never fail or emit diagnostics on conn:2.
      staleRefresh.reject(Object.assign(new Error('stale conflict'), { status: 409 }));
      for (let i = 0; i < 10; i += 1) await Promise.resolve();

      expect(states).not.toContain('conflict');
      expect(diagnostics).toHaveLength(0);
      expect(transport.longPolls[1]?.aborted).toBe(false);
      await client.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
