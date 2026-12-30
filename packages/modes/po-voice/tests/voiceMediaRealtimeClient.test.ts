import { afterEach, describe, expect, it, vi } from 'vitest';

import { VoiceMediaClient, type RealtimeBrowserSessionFactory } from '../src/dataTypes/voiceMediaClient';
import { VOICE_MEDIA_PROTOCOL_VERSION } from '../src/types/clientMedia';
import type {
  VoiceMediaCapture,
  VoiceMediaClientEvent,
  VoiceMediaDevice,
  VoiceMediaPlayback,
  VoiceMediaPlaybackResult,
  VoiceMediaTransport,
} from '../src/types/clientMedia';
import type { BrowserRealtimeOptions, RealtimeBrowserState } from '../src/types/realtime';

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
    } catch {
      await Promise.resolve();
    }
  }
  assertion();
}

class FakeDevice implements VoiceMediaDevice {
  public readonly capabilities = {
    capture: true,
    playback: true,
    captureActivity: false,
    autonomousOrchestration: false,
    realtime: true,
  };
  public readonly captures: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
  public readonly playbacks: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
  public readonly close = vi.fn(async () => undefined);

  public async startCapture(): Promise<VoiceMediaCapture> {
    const capture = { stop: vi.fn(async () => undefined) };
    this.captures.push(capture);
    return capture;
  }

  public speak(request: Extract<VoiceMediaClientEvent, { type: 'playback-start' }>): VoiceMediaPlayback {
    const playback = { stop: vi.fn(), completion: new Promise<VoiceMediaPlaybackResult>(() => undefined) };
    this.playbacks.push(playback);
    return {
      ...playback,
      completion: playback.completion.then(() => ({ playbackId: request.playbackId, outcome: 'completed' })),
    };
  }
}

class FakeTransport implements VoiceMediaTransport {
  public readonly disconnect = vi.fn(async () => undefined);
  public readonly captureStopped = vi.fn(async () => undefined);
  public readonly playbackFinished = vi.fn(async () => undefined);
  public readonly realtimeNegotiate = vi.fn(async () => 'answer');
  public readonly realtimeEvents: string[] = [];
  public readonly realtimeStates: RealtimeBrowserState[] = [];
  public readonly connectionIds: string[] = [];
  private pending:
    | {
        resolve(event: VoiceMediaClientEvent | undefined): void;
        reject(error: Error): void;
      }
    | undefined;

  public async connect(
    _clientId: string,
    connectionId: string,
  ): Promise<{ version: typeof VOICE_MEDIA_PROTOCOL_VERSION; cursor: number }> {
    this.connectionIds.push(connectionId);
    return { version: VOICE_MEDIA_PROTOCOL_VERSION, cursor: 0 };
  }

  public nextEvent(
    _clientId: string,
    _connectionId: string,
    _after: number,
    signal: AbortSignal,
  ): Promise<VoiceMediaClientEvent | undefined> {
    const next = deferred<VoiceMediaClientEvent | undefined>();
    this.pending = next;
    signal.addEventListener('abort', () => next.reject(new Error('aborted')), { once: true });
    return next.promise;
  }

  public push(event: VoiceMediaClientEvent): void {
    const pending = this.pending;
    if (pending === undefined) throw new Error('No pending browser event poll.');
    this.pending = undefined;
    pending.resolve(event);
  }

  public failConnection(error = new Error('connection lost')): void {
    const pending = this.pending;
    if (pending === undefined) throw new Error('No pending browser event poll.');
    this.pending = undefined;
    pending.reject(error);
  }

  public async sendAudio(): Promise<void> {}

  public realtimeEvent = vi.fn(
    async (_clientId: string, _connectionId: string, _activationId: string, event: string): Promise<void> => {
      this.realtimeEvents.push(event);
    },
  );

  public realtimeState = vi.fn(
    async (
      _clientId: string,
      _connectionId: string,
      _activationId: string,
      state: RealtimeBrowserState,
    ): Promise<void> => {
      this.realtimeStates.push(state);
    },
  );
}

class FakeRealtimeSession {
  public readonly close = vi.fn(() => {
    this.closed = true;
    this.options.onState({ connection: 'closed', listening: false, speaking: false, muted: false });
  });
  public readonly mute = vi.fn((muted: boolean) =>
    this.options.onState({ connection: 'connected', listening: !muted, speaking: false, muted }),
  );
  public readonly interruptSpeech = vi.fn();
  public readonly send = vi.fn();
  public closed = false;

  public constructor(
    private readonly options: BrowserRealtimeOptions,
    private readonly startGate: Promise<void> = Promise.resolve(),
  ) {}

  public async start(): Promise<void> {
    this.options.onState({ connection: 'connecting', listening: false, speaking: false, muted: false });
    await this.startGate;
    if (!this.closed) this.options.onState({ connection: 'connected', listening: true, speaking: false, muted: false });
  }

  public providerEvent(event: string): void {
    this.options.onEvent(event);
  }
}

function realtimeStart(
  sequence: number,
  activationId: string,
): Extract<VoiceMediaClientEvent, { type: 'realtime-start' }> {
  return { sequence, type: 'realtime-start', activationId };
}

function realtimeStop(sequence: number, activationId: string): VoiceMediaClientEvent {
  return { sequence, type: 'realtime-stop', activationId };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('VoiceMediaClient browser realtime integration', () => {
  it('passes the start mute flag to the realtime session factory', async () => {
    const transport = new FakeTransport();
    const factory = vi.fn((options: BrowserRealtimeOptions) => new FakeRealtimeSession(options));
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      undefined,
      factory,
    );
    const binding = {
      callGenerationId: 'physical',
      protocol: 'quicksilver',
      controlTransport: 'client-relay',
    } as const;
    client.start();
    try {
      await eventually(() => expect(transport.connectionIds).toHaveLength(1));
      transport.push({
        ...realtimeStart(1, 'activation'),
        ...binding,
        muted: true,
        exactReadbackCorrelation: true,
      } as VoiceMediaClientEvent);
      await eventually(() =>
        expect(factory).toHaveBeenCalledWith(
          expect.objectContaining({ ...binding, muted: true, exactReadbackCorrelation: true }),
        ),
      );
      const send = factory.mock.results[0]!.value.send;
      const message = JSON.stringify({
        kind: 'approval_readback',
        activationId: 'activation',
        readbackCorrelationId: 'one',
        approvalId: 'ask',
        revision: 1,
        text: 'Allow?',
      });
      const command = { ...binding, type: 'realtime-send' as const, activationId: 'activation' };
      await eventually(() =>
        expect(() => transport.push({ ...command, sequence: 2, messages: ['other', message] })).not.toThrow(),
      );
      await eventually(() =>
        expect(() => transport.push({ ...command, sequence: 3, messages: [message] })).not.toThrow(),
      );
      await eventually(() => expect(send).toHaveBeenCalledExactlyOnceWith(message));
    } finally {
      await client.stop();
    }
    expect(transport.realtimeState).toHaveBeenCalledWith(
      'client',
      expect.any(String),
      'activation',
      expect.objectContaining({ connection: 'closed' }),
      binding,
    );
    expect(transport.realtimeStates.filter((state) => state.connection === 'closed')).toHaveLength(1);
  });

  it('preserves microphone failure details after closing the peer', async () => {
    const gate = deferred<void>();
    const transport = new FakeTransport();
    const onState = vi.fn();
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      onState,
      (options) => new FakeRealtimeSession(options, gate.promise),
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push(realtimeStart(1, 'activation'));
    await eventually(() => expect(onState).toHaveBeenCalled());
    gate.reject(new Error('Microphone permission denied'));
    await eventually(() =>
      expect(onState).toHaveBeenLastCalledWith(
        expect.objectContaining({
          connection: 'failed',
          error: 'Microphone permission denied',
        }),
      ),
    );
    await client.stop();
  });

  it('keeps polling and closes synchronously when stop arrives before realtime start completes', async () => {
    const gate = deferred<void>();
    const sessions: FakeRealtimeSession[] = [];
    const factory: RealtimeBrowserSessionFactory = (options) => {
      const session = new FakeRealtimeSession(options, gate.promise);
      sessions.push(session);
      return session;
    };
    const transport = new FakeTransport();
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      undefined,
      factory,
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));

    transport.push(realtimeStart(1, 'activation'));
    await eventually(() => expect(sessions).toHaveLength(1));
    await eventually(() => expect(() => transport.push(realtimeStop(2, 'activation'))).not.toThrow());
    await eventually(() => expect(sessions[0]!.close).toHaveBeenCalledOnce());

    gate.resolve(undefined);
    await Promise.resolve();
    expect(transport.connectionIds).toHaveLength(1);
    await client.stop();
  });

  it('keeps its lease and joins the replacement call when the host moves Live to another session', async () => {
    const sessions: FakeRealtimeSession[] = [];
    const transport = new FakeTransport();
    const states: Array<RealtimeBrowserState | undefined> = [];
    // The web page and the phone both retire this client as soon as the call reports no state.
    const client: VoiceMediaClient = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      (state, interrupted) => {
        states.push(state);
        if (state === undefined && !interrupted) void client.stop(false);
      },
      (options) => {
        const session = new FakeRealtimeSession(options);
        sessions.push(session);
        return session;
      },
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push(realtimeStart(1, 'activation'));
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('connected'));

    transport.push({ sequence: 2, type: 'realtime-stop', activationId: 'activation', moving: true, muted: true });
    await eventually(() => expect(sessions[0]!.close).toHaveBeenCalledOnce());
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('closed'));
    expect(states.at(-1)).toEqual({ connection: 'connecting', listening: false, speaking: false, muted: true });

    await eventually(() => expect(() => transport.push(realtimeStart(3, 'activation'))).not.toThrow());
    await eventually(() => expect(sessions).toHaveLength(2));
    await eventually(() => expect(states.at(-1)?.connection).toBe('connected'));
    expect(states).not.toContain(undefined);
    expect(transport.disconnect).not.toHaveBeenCalled();
    expect(transport.connectionIds).toHaveLength(1);
    await client.stop();
  });

  it('ends the call when a move stops without a replacement', async () => {
    const transport = new FakeTransport();
    const onState = vi.fn();
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      onState,
      (options) => new FakeRealtimeSession(options),
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push(realtimeStart(1, 'activation'));
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('connected'));
    transport.push({ sequence: 2, type: 'realtime-stop', activationId: 'activation', moving: true });
    await eventually(() => expect(() => transport.push(realtimeStop(3, 'other'))).not.toThrow());
    await eventually(() => expect(() => transport.push(realtimeStop(4, 'activation'))).not.toThrow());
    await eventually(() => expect(onState).toHaveBeenLastCalledWith(undefined, false));
    expect(onState.mock.calls.filter(([state]) => state === undefined)).toHaveLength(1);
    await client.stop();
  });

  it('refuses stale activation controls and excludes realtime from legacy capture', async () => {
    const sessions: FakeRealtimeSession[] = [];
    const factory: RealtimeBrowserSessionFactory = (options) => {
      const session = new FakeRealtimeSession(options);
      sessions.push(session);
      return session;
    };
    const device = new FakeDevice();
    const transport = new FakeTransport();
    const client = new VoiceMediaClient('client', 'connection', transport, device, undefined, undefined, factory);
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push(realtimeStart(1, 'current'));
    await eventually(() => expect(sessions).toHaveLength(1));
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('connected'));

    transport.push({ sequence: 2, type: 'realtime-control', activationId: 'stale', action: 'mute' });
    await eventually(() =>
      expect(() =>
        transport.push({ sequence: 3, type: 'realtime-control', activationId: 'current', action: 'mute' }),
      ).not.toThrow(),
    );
    await eventually(() => expect(sessions[0]!.mute).toHaveBeenCalledOnce());

    transport.push({
      sequence: 4,
      type: 'capture-start',
      captureId: 'capture',
      sampleRate: 16_000,
      channels: 1,
      bitsPerSample: 16,
      configuration: { mode: 'manual', activityControl: 'host' },
    });
    await eventually(() => expect(sessions[0]!.close).toHaveBeenCalledOnce());
    await eventually(() => expect(device.captures).toHaveLength(1));
    await client.stop();
  });

  it('refreshes approval only for the current activation and bound call generation', async () => {
    const transport = new FakeTransport();
    const refresh = vi.fn();
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      undefined,
      (options) => new FakeRealtimeSession(options),
      undefined,
      refresh,
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push({ sequence: 1, type: 'realtime-start', activationId: 'current', callGenerationId: 'call' });
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('connected'));
    const changed = { type: 'approval-changed', activationId: 'current', callGenerationId: 'call' } as const;
    for (const event of [
      { ...changed, sequence: 2, activationId: 'stale' },
      { ...changed, sequence: 3, callGenerationId: 'old' },
      { ...changed, sequence: 4 },
    ]) {
      await eventually(() => expect(() => transport.push(event)).not.toThrow());
    }
    await eventually(() => expect(refresh).toHaveBeenCalledOnce());
    await client.stop();
  });

  it('opens a session only when the command carries the current activation', async () => {
    const transport = new FakeTransport();
    const onOpenSession = vi.fn();
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      undefined,
      (options) => new FakeRealtimeSession(options),
      onOpenSession,
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push(realtimeStart(1, 'current'));
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('connected'));
    transport.push({ sequence: 2, type: 'open-session', activationId: 'stale', sessionId: 'other' });
    await eventually(() =>
      expect(() =>
        transport.push({ sequence: 3, type: 'open-session', activationId: 'current', sessionId: 'work' }),
      ).not.toThrow(),
    );
    await eventually(() => expect(onOpenSession).toHaveBeenCalledWith('work'));
    expect(onOpenSession).toHaveBeenCalledOnce();
    await client.stop();
  });

  it('orders browser state and provider event posts, then tears down on a post failure', async () => {
    const sessions: FakeRealtimeSession[] = [];
    const factory: RealtimeBrowserSessionFactory = (options) => {
      const session = new FakeRealtimeSession(options);
      sessions.push(session);
      return session;
    };
    const transport = new FakeTransport();
    const order: string[] = [];
    transport.realtimeState.mockImplementation(async (_client, _connection, _activation, state) => {
      order.push(`state:${state.connection}`);
    });
    const postFailure = deferred<void>();
    transport.realtimeEvent = vi.fn(async (_client, _connection, _activation, event) => {
      order.push(`event:${event}`);
      await postFailure.promise;
    });
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      undefined,
      factory,
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push(realtimeStart(1, 'activation'));
    await eventually(() => expect(sessions).toHaveLength(1));
    sessions[0]!.providerEvent('{"type":"ready"}');
    await eventually(() => expect(order).toContain('event:{"type":"ready"}'));

    postFailure.reject(new Error('state upload failed'));
    await eventually(() => expect(sessions[0]!.close).toHaveBeenCalledOnce());
    await client.stop();
  });

  it('does not recreate realtime microphone media after reconnecting', async () => {
    vi.useFakeTimers();
    const sessions: FakeRealtimeSession[] = [];
    const factory: RealtimeBrowserSessionFactory = (options) => {
      const session = new FakeRealtimeSession(options);
      sessions.push(session);
      return session;
    };
    const transport = new FakeTransport();
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      undefined,
      factory,
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push(realtimeStart(1, 'activation'));
    await eventually(() => expect(sessions).toHaveLength(1));
    transport.failConnection();
    await eventually(() => expect(sessions[0]!.close).toHaveBeenCalledOnce());

    await vi.advanceTimersByTimeAsync(2_000);
    await eventually(() => expect(transport.connectionIds).toHaveLength(2));
    expect(sessions).toHaveLength(1);
    await client.stop();
  });
  it('drops queued utterances after local end but reports physical closure', async () => {
    const sessions: FakeRealtimeSession[] = [];
    const factory: RealtimeBrowserSessionFactory = (options) => {
      const session = new FakeRealtimeSession(options);
      sessions.push(session);
      return session;
    };
    const transport = new FakeTransport();
    const gate = deferred<void>();
    transport.realtimeEvent.mockImplementationOnce(async () => gate.promise);
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      undefined,
      factory,
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push(realtimeStart(1, 'activation'));
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('connected'));
    sessions[0]!.providerEvent('first-in-flight');
    await eventually(() => expect(transport.realtimeEvent).toHaveBeenCalledOnce());
    sessions[0]!.providerEvent('queued-stale-delegation');
    transport.push(realtimeStop(2, 'activation'));
    await eventually(() => expect(sessions[0]!.close).toHaveBeenCalledOnce());
    gate.resolve(undefined);
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('closed'));
    expect(transport.realtimeEvent).toHaveBeenCalledOnce();
    await client.stop();
  });

  it('marks a realtime close forced by a displaced lease as interrupted, unlike an intentional stop', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const onState = vi.fn();
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      onState,
      (options) => new FakeRealtimeSession(options),
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push(realtimeStart(1, 'stopped'));
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('connected'));
    transport.push(realtimeStop(2, 'stopped'));
    await eventually(() => expect(onState).toHaveBeenLastCalledWith(undefined, false));
    await eventually(() => expect(() => transport.push(realtimeStart(3, 'displaced'))).not.toThrow());
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('connected'));
    transport.failConnection(
      Object.assign(new Error('Voice media client does not own this session.'), { status: 409 }),
    );
    await eventually(() => expect(onState).toHaveBeenLastCalledWith(undefined, true));
    await client.stop();
  });

  it('forwards only host-fenced realtime-send messages to onRealtimeSend', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const sessions: FakeRealtimeSession[] = [];
    const onSend = vi.fn();
    const client = new VoiceMediaClient(
      'client',
      'connection',
      transport,
      new FakeDevice(),
      undefined,
      undefined,
      (options) => {
        const session = new FakeRealtimeSession(options);
        sessions.push(session);
        return session;
      },
      undefined,
      undefined,
      undefined,
      undefined,
      onSend,
    );
    client.start();
    await eventually(() => expect(transport.connectionIds).toHaveLength(1));
    transport.push({ ...realtimeStart(1, 'activation'), callGenerationId: 'gen-1' });
    await eventually(() => expect(transport.realtimeStates.at(-1)?.connection).toBe('connected'));

    const stale = JSON.stringify({
      type: 'delegation.context.append',
      delegation_item_id: 'd-stale',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'stale' }],
    });
    const pushWhenReady = async (event: VoiceMediaClientEvent) => {
      await eventually(() => expect(() => transport.push(event)).not.toThrow());
    };
    await pushWhenReady({
      sequence: 2,
      type: 'realtime-send',
      activationId: 'other-activation',
      callGenerationId: 'gen-1',
      messages: [stale],
    });
    await pushWhenReady({
      sequence: 3,
      type: 'realtime-send',
      activationId: 'activation',
      callGenerationId: 'other-gen',
      messages: [stale],
    });
    const current = JSON.stringify({
      type: 'delegation.context.append',
      delegation_item_id: 'd-1',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'done' }],
    });
    await pushWhenReady({
      sequence: 4,
      type: 'realtime-send',
      activationId: 'activation',
      callGenerationId: 'gen-1',
      messages: [current],
    });
    await eventually(() => expect(sessions[0]!.send).toHaveBeenCalledWith(current));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(current);
    await client.stop();
  });
});

it('renews Live only on host contact and joins late permission before sending exact terminal proof', async () => {
  vi.useFakeTimers();
  const transport = Object.assign(new FakeTransport(), { deviceReleased: vi.fn(async () => {}) });
  const connect = {
    version: VOICE_MEDIA_PROTOCOL_VERSION,
    cursor: 0,
    terminalDeviceRelease: true,
    acquisitionToken: 'lease',
  } as const;
  const reconnect = vi.spyOn(transport, 'connect').mockResolvedValue(connect);
  const polls = vi.spyOn(transport, 'nextEvent');
  const gate = deferred<void>();
  const sessions: FakeRealtimeSession[] = [];
  let signal: AbortSignal | undefined;
  const client = new VoiceMediaClient(
    'client',
    'connection',
    transport,
    new FakeDevice(),
    undefined,
    undefined,
    (options) => {
      signal = options.signal;
      const session = new FakeRealtimeSession(options, gate.promise);
      sessions.push(session);
      return session;
    },
  );
  client.start();
  await vi.advanceTimersByTimeAsync(0);
  transport.push({
    type: 'realtime-start',
    sequence: 1,
    activationId: 'active',
    acquisitionToken: 'live',
    retirementGeneration: 9,
  });
  await vi.advanceTimersByTimeAsync(14000);
  const contact = (polls.mock.calls.at(-1) as unknown[])[4] as () => void;
  contact();
  await vi.advanceTimersByTimeAsync(14999);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(sessions[0]?.close).toHaveBeenCalledOnce();
  expect(transport.realtimeStates.some((state) => state.acquisitionToken)).toBe(false);
  sessions[0]!.providerEvent('stale');
  await vi.advanceTimersByTimeAsync(2000);
  expect(reconnect).toHaveBeenCalledOnce();
  gate.resolve(undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.realtimeEvents).toEqual([]);
  expect(transport.realtimeStates.at(-1)).toMatchObject({
    connection: 'closed',
    hardwareReleased: true,
    peerClosed: true,
    acquisitionToken: 'live',
    retirementGeneration: 9,
  });
  expect(transport.deviceReleased).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(reconnect).toHaveBeenCalledTimes(2);
  expect(reconnect.mock.calls[1]![1]).not.toBe(reconnect.mock.calls[0]![1]);
  transport.push({
    type: 'realtime-start',
    sequence: 1,
    activationId: 'replacement',
    acquisitionToken: 'replacement-token',
    retirementGeneration: 10,
  });
  await vi.advanceTimersByTimeAsync(14000);
  expect(sessions).toHaveLength(2);
  contact(); // The expired poll cannot renew the replacement lease.
  await vi.advanceTimersByTimeAsync(1000);
  expect(sessions[1]!.close).toHaveBeenCalledOnce();
  await client.stop();
});

it('suppresses only the bound activation output without changing microphone state', async () => {
  vi.useFakeTimers();
  const transport = new FakeTransport();
  const setOutputSuppressed = vi.fn();
  const mute = vi.fn();
  const client = new VoiceMediaClient(
    'client',
    'connection',
    transport,
    new FakeDevice(),
    undefined,
    undefined,
    (options) => Object.assign(new FakeRealtimeSession(options), { setOutputSuppressed, mute }),
  );
  client.start();
  await vi.advanceTimersByTimeAsync(0);
  transport.push({
    type: 'realtime-start',
    sequence: 1,
    activationId: 'active',
    callGenerationId: 'call',
    outputSuppressed: true,
  });
  await vi.advanceTimersByTimeAsync(0);
  const control = { type: 'realtime-control', activationId: 'active', action: 'unsilenceOutput' } as const;
  transport.push({ ...control, sequence: 2, callGenerationId: 'old' });
  await vi.advanceTimersByTimeAsync(0);
  expect(setOutputSuppressed).toHaveBeenCalledExactlyOnceWith(true);
  transport.push({ ...control, sequence: 3, callGenerationId: 'call' });
  await vi.advanceTimersByTimeAsync(0);
  expect(setOutputSuppressed.mock.calls).toEqual([[true], [false]]);
  expect(mute).not.toHaveBeenCalled();
  await client.stop();
});

it('drops late events from obsolete realtime sessions before invoking onRealtimeEvent', async () => {
  const transport = new FakeTransport();
  const sessions: FakeRealtimeSession[] = [];
  const onRealtimeEvent = vi.fn();
  const client = new VoiceMediaClient(
    'client',
    'connection',
    transport,
    new FakeDevice(),
    undefined,
    undefined,
    (options) => {
      const session = new FakeRealtimeSession(options);
      sessions.push(session);
      return session;
    },
    undefined,
    undefined,
    undefined,
    onRealtimeEvent,
  );
  client.start();
  await eventually(() => expect(transport.connectionIds).toHaveLength(1));
  transport.push({ type: 'realtime-start', sequence: 1, activationId: 'first', muted: false });
  await eventually(() => expect(sessions).toHaveLength(1));

  sessions[0]!.providerEvent(JSON.stringify({ type: 'turn.done', turn: { role: 'user', transcript: 'first' } }));
  expect(onRealtimeEvent).toHaveBeenCalledTimes(1);
  await eventually(() => expect(transport.realtimeEvent).toHaveBeenCalledTimes(1));

  transport.push({ type: 'realtime-start', sequence: 2, activationId: 'second', muted: false });
  await eventually(() => expect(sessions).toHaveLength(2));

  // Late event from the replaced session must be dropped for both captioning and relay.
  sessions[0]!.providerEvent(JSON.stringify({ type: 'turn.done', turn: { role: 'assistant', transcript: 'stale' } }));
  await Promise.resolve();
  expect(onRealtimeEvent).toHaveBeenCalledTimes(1);
  expect(transport.realtimeEvent).toHaveBeenCalledTimes(1);

  sessions[1]!.providerEvent(JSON.stringify({ type: 'turn.done', turn: { role: 'assistant', transcript: 'current' } }));
  expect(onRealtimeEvent).toHaveBeenCalledTimes(2);
  expect(onRealtimeEvent).toHaveBeenLastCalledWith(
    JSON.stringify({ type: 'turn.done', turn: { role: 'assistant', transcript: 'current' } }),
  );
  await eventually(() => expect(transport.realtimeEvent).toHaveBeenCalledTimes(2));

  client.endRealtime();
  sessions[1]!.providerEvent(JSON.stringify({ type: 'turn.done', turn: { role: 'user', transcript: 'after-end' } }));
  await Promise.resolve();
  expect(onRealtimeEvent).toHaveBeenCalledTimes(2);
  expect(transport.realtimeEvent).toHaveBeenCalledTimes(2);
  await client.stop();
});
