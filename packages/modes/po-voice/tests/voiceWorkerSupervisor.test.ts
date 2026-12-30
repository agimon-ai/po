import { afterEach, describe, expect, it, vi } from 'vitest';

import { VOICE_WORKER_PROTOCOL_VERSION } from '../src/services/voiceWorkerProtocol';
import type { VoiceWorkerHandle } from '../src/services/voiceWorkerSupervisor';
import { VoiceWorkerSupervisor } from '../src/services/voiceWorkerSupervisor';

type Listener = (value: never) => void;

class FakeWorker {
  public readonly posted: unknown[] = [];
  public terminated = false;
  public unreferenced = false;
  private readonly listeners = new Map<string, Listener[]>();

  public postMessage(value: unknown): void {
    this.posted.push(value);
  }

  public on(event: string, listener: Listener): this {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  public emit(event: string, value: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value as never);
  }

  public async terminate(): Promise<number> {
    this.terminated = true;
    return 0;
  }

  public unref(): void {
    this.unreferenced = true;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('VoiceWorkerSupervisor', () => {
  it('validates events and restarts a failed worker', async () => {
    const workers: FakeWorker[] = [];
    const events: string[] = [];
    const restarted: string[] = [];
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker as unknown as VoiceWorkerHandle;
      },
      onEvent: (event) => events.push(event.kind),
      onRestart: (reason) => restarted.push(reason),
    });

    supervisor.start();
    workers[0]!.emit('message', {
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 0,
      kind: 'ready',
      capabilities: [],
    });
    workers[0]!.emit('error', new Error('crashed'));

    await vi.waitFor(() => expect(workers).toHaveLength(2));
    expect(events).toEqual(['ready']);
    expect(restarted).toEqual(['error']);
    expect(workers).toHaveLength(2);
    expect(workers[0]!.terminated).toBe(true);
    expect(workers[1]!.unreferenced).toBe(true);
    await supervisor.stop();
  });

  it('does not recover the spool until worker exit and media release both settle', async () => {
    const first = new FakeWorker();
    const replacement = new FakeWorker();
    let release!: () => void;
    const closed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const closeMedia = vi.fn(() => closed);
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: vi.fn().mockReturnValueOnce(Object.assign(first, { closeMedia })).mockReturnValue(replacement),
      onEvent: vi.fn(),
    });
    supervisor.start();
    first.emit('error', new Error('crashed'));
    await vi.waitFor(() => expect(closeMedia).toHaveBeenCalledOnce());
    expect(replacement.unreferenced).toBe(false);
    expect(() => supervisor.start()).toThrow('shutdown is not confirmed');
    release();
    await vi.waitFor(() => expect(replacement.unreferenced).toBe(true));
    await supervisor.stop();
  });

  it('joins retired workers before completing shutdown', async () => {
    const first = new FakeWorker();
    const replacement = new FakeWorker();
    let release!: (code: number) => void;
    const termination = new Promise<number>((resolve) => {
      release = resolve;
    });
    vi.spyOn(first, 'terminate').mockReturnValue(termination);
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: vi.fn().mockReturnValueOnce(first).mockReturnValue(replacement),
      onEvent: vi.fn(),
    });
    supervisor.start();
    first.emit('error', new Error('retiring'));
    let closed = false;
    const stop = supervisor.stop().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(replacement.unreferenced).toBe(false);
    expect(closed).toBe(false);
    release(0);
    await stop;
    expect(closed).toBe(true);
  });

  it('blocks replacement and keeps failed retirement visible', async () => {
    const first = new FakeWorker();
    const replacement = new FakeWorker();
    vi.spyOn(first, 'terminate').mockRejectedValue(new Error('unconfirmed'));
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: vi.fn().mockReturnValueOnce(first).mockReturnValue(replacement),
      onEvent: vi.fn(),
    });
    supervisor.start();
    first.emit('error', new Error('retiring'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stopping = supervisor.stop();
    await expect(stopping).rejects.toThrow('Voice worker termination failed.');
    expect(supervisor.stop()).toBe(stopping);
    expect(replacement.unreferenced).toBe(false);
    expect(() => supervisor.start()).toThrow('shutdown is not confirmed');
  });

  it('releases supervision when a restart cannot launch', async () => {
    vi.useFakeTimers();
    const first = new FakeWorker();
    const exhausted = vi.fn();
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: vi
        .fn()
        .mockReturnValueOnce(first)
        .mockImplementation(() => {
          throw new Error('launch failed');
        }),
      onEvent: vi.fn(),
      onExhausted: exhausted,
    });
    supervisor.start();
    first.emit('error', new Error('retiring'));
    await vi.advanceTimersByTimeAsync(0);
    await supervisor.stop();
    expect(exhausted).toHaveBeenCalledExactlyOnceWith('error');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('exhausts the restart budget across ready-then-crash cycles', async () => {
    const workers: FakeWorker[] = [];
    const exhausted: string[] = [];
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker as unknown as VoiceWorkerHandle;
      },
      onEvent: () => undefined,
      onExhausted: (reason) => exhausted.push(reason),
      maxRestarts: 1,
    });

    supervisor.start();
    workers[0]!.emit('message', {
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 0,
      kind: 'ready',
      capabilities: [],
    });
    workers[0]!.emit('error', new Error('first crash'));
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    workers[1]!.emit('message', {
      version: VOICE_WORKER_PROTOCOL_VERSION,
      sequence: 0,
      kind: 'ready',
      capabilities: [],
    });
    workers[1]!.emit('error', new Error('second crash'));

    expect(workers).toHaveLength(2);
    await vi.waitFor(() => expect(exhausted).toHaveLength(1));
    expect(workers.every((worker) => worker.terminated)).toBe(true);
    expect(exhausted).toEqual(['error']);
    await supervisor.stop();
  });

  it('restarts after a missed heartbeat', async () => {
    vi.useFakeTimers();
    let now = 0;
    const workers: FakeWorker[] = [];
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker as unknown as VoiceWorkerHandle;
      },
      onEvent: () => undefined,
      now: () => now,
      heartbeatTimeoutMs: 100,
      heartbeatCheckMs: 50,
    });

    supervisor.start();
    now = 101;
    await vi.advanceTimersByTimeAsync(50);

    expect(workers).toHaveLength(2);
    await supervisor.stop();
  });

  it('waits for graceful worker exit without forcing termination', async () => {
    const worker = new FakeWorker();
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: () => worker as unknown as VoiceWorkerHandle,
      onEvent: () => undefined,
    });
    supervisor.start();

    const stopping = supervisor.stopGracefully(1_000);
    worker.emit('exit', 0);
    await stopping;

    expect(worker.terminated).toBe(false);
  });

  it('forces termination when graceful worker exit times out', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: () => worker as unknown as VoiceWorkerHandle,
      onEvent: () => undefined,
    });
    supervisor.start();

    const stopping = supervisor.stopGracefully(100);
    await vi.advanceTimersByTimeAsync(100);
    await stopping;

    expect(worker.terminated).toBe(true);
  });
});

it('reports only fixed reasons when malformed input triggers a failed restart', async () => {
  const { defaultVoiceLogger } = await import('../src/services/voiceLogger');
  const first = new FakeWorker();
  const warn = vi.fn();
  const exhausted = vi.fn();
  const supervisor = new VoiceWorkerSupervisor({
    logger: { ...defaultVoiceLogger, warn },
    createWorker: vi
      .fn()
      .mockReturnValueOnce(first)
      .mockImplementation(() => {
        throw new Error('private-launch');
      }),
    onEvent: vi.fn(),
    onExhausted: exhausted,
  });
  supervisor.start();
  first.emit('message', { private: 'private-payload' });
  await vi.waitFor(() => expect(exhausted).toHaveBeenCalledExactlyOnceWith('error'));
  await supervisor.stop();
  expect(warn.mock.calls).toEqual([
    ['Voice worker supervision error: malformed_event.'],
    ['Voice worker supervision error: restart_spawn_failed.'],
  ]);
});
