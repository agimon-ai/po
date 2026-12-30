import { describe, expect, it, vi } from 'vitest';

import { EXIT_OUTPUT_DRAIN_MS, MAX_EXIT_DRAIN_CHARS } from '../../src/constants/spawner';
import type { RunnerExtendedProcessSpawner, RunnerHostPlatform } from '../../src/services/runnerPlatform';
import { NodeSpawner } from '../../src/services/spawner';
import { createTestRunnerPlatform } from '../helpers/platform';

type FakeChild = ReturnType<RunnerExtendedProcessSpawner>;

interface FakePipe {
  readonly stream: NonNullable<FakeChild['stdout']>;
  readonly queue: (string | Uint8Array)[];
  readCalls: number;
  destroyed: boolean;
  emitReadable(): void;
  readableListenerCount(): number;
}

function createFakePipe(): FakePipe {
  const listeners = new Map<string, Set<(...args: never[]) => void>>();
  const queue: (string | Uint8Array)[] = [];
  const pipe: FakePipe = {
    queue,
    readCalls: 0,
    destroyed: false,
    emitReadable() {
      const snapshot = Array.from(listeners.get('readable') ?? []);
      for (const listener of snapshot) {
        (listener as () => void)();
      }
    },
    readableListenerCount() {
      return listeners.get('readable')?.size ?? 0;
    },
    stream: {
      setEncoding() {
        return undefined;
      },
      read() {
        pipe.readCalls += 1;
        return queue.shift() ?? null;
      },
      on(event: string, listener: (...args: never[]) => void) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
      },
      off(event: string, listener: (...args: never[]) => void) {
        listeners.get(event)?.delete(listener);
      },
      destroy() {
        pipe.destroyed = true;
      },
    } as unknown as NonNullable<FakeChild['stdout']>,
  };
  return pipe;
}

function createFakeSpawnerPlatform() {
  const stdout = createFakePipe();
  const stderr = createFakePipe();
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const addListener = (event: string, listener: (...args: unknown[]) => void): void => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(listener);
  };
  const emit = (event: string, ...args: unknown[]): boolean => {
    const set = listeners.get(event);
    if (!set || set.size === 0) return false;
    const snapshot = Array.from(set);
    for (const listener of snapshot) listener(...args);
    return true;
  };
  const fakeChild = {
    pid: 4242,
    stdout: stdout.stream,
    stderr: stderr.stream,
    stdin: null,
    on(event: string, listener: (...args: unknown[]) => void) {
      addListener(event, listener);
      return fakeChild;
    },
    once(event: string, listener: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => {
        listeners.get(event)?.delete(wrapped);
        listener(...args);
      };
      addListener(event, wrapped);
      return fakeChild;
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(listener);
      return fakeChild;
    },
    emit,
    kill() {
      return true;
    },
    unref() {
      return fakeChild;
    },
  } as unknown as FakeChild;

  const base = createTestRunnerPlatform();
  const platform: RunnerHostPlatform = {
    ...base,
    hostRuntime: {
      ...base.hostRuntime,
      spawnExtendedProcess: () => fakeChild,
    },
  };
  return { platform, stdout, stderr, emit };
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('NodeSpawner', () => {
  it('finishes a piped command when a descendant keeps its output pipes open', async () => {
    const spawner = new NodeSpawner(createTestRunnerPlatform());
    const startedAt = Date.now();
    const child = spawner.spawn({
      command: "sleep 2 & printf 'batch-complete\\n' | tail -n 1",
      cwd: process.cwd(),
      env: process.env,
      detached: true,
    });
    let output = '';
    child.onOutput((chunk) => {
      output += chunk;
    });
    const outcome = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.onExit(resolve);
      child.onError(reject);
    });

    await expect(outcome).resolves.toEqual({ code: 0, signal: null });
    expect(output).toContain('batch-complete');
    expect(Date.now() - startedAt).toBeLessThan(550);
    await new Promise<void>((resolve) => setTimeout(resolve, 650));
    expect(output).not.toContain('late');
  }, 10_000);

  it('drains stdout and stderr serially with backpressure and alternating fairness', async () => {
    const { platform, stdout, stderr, emit } = createFakeSpawnerPlatform();
    const child = new NodeSpawner(platform).spawn({
      command: 'echo test',
      cwd: process.cwd(),
      env: {},
      detached: false,
    });

    const gates = [createDeferred(), createDeferred(), createDeferred(), createDeferred()];
    const received: string[] = [];
    let callIndex = 0;
    child.onOutputAwaited?.(async (chunk, stream) => {
      const current = callIndex++;
      received.push(`${stream}:${chunk}`);
      await gates[current].promise;
    });

    let exitResult: unknown;
    child.onExit((result) => {
      exitResult = result;
    });

    stdout.queue.push('a1', 'a2');
    stderr.queue.push('b1', 'b2');
    stdout.emitReadable();
    stderr.emitReadable();

    expect(received).toEqual(['stdout:a1']);
    expect(stdout.readCalls).toBe(1);
    expect(stderr.readCalls).toBe(0);

    // Re-entrant readable events while a write is in flight must not read ahead.
    stdout.emitReadable();
    stderr.emitReadable();
    expect(received).toEqual(['stdout:a1']);

    emit('close', 0, null);
    expect(exitResult).toBeUndefined();

    gates[0].resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual(['stdout:a1', 'stderr:b1']);
    expect(exitResult).toBeUndefined();

    gates[1].resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual(['stdout:a1', 'stderr:b1', 'stdout:a2']);

    gates[2].resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual(['stdout:a1', 'stderr:b1', 'stdout:a2', 'stderr:b2']);

    gates[3].resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(exitResult).toEqual({ code: 0, signal: null });
    expect(stdout.destroyed).toBe(true);
    expect(stderr.destroyed).toBe(true);
    expect(stdout.readableListenerCount()).toBe(0);
    expect(stderr.readableListenerCount()).toBe(0);
  });

  it('preserves idle deadline across slow writes and cancels draining after expiry', async () => {
    vi.useFakeTimers();
    try {
      const { platform, stdout, stderr, emit } = createFakeSpawnerPlatform();
      const child = new NodeSpawner(platform).spawn({
        command: 'echo slow',
        cwd: process.cwd(),
        env: {},
        detached: false,
      });

      const gate = createDeferred();
      const received: string[] = [];
      child.onOutputAwaited?.(async (chunk, stream) => {
        received.push(`${stream}:${chunk}`);
        await gate.promise;
      });

      let exitResult: unknown;
      child.onExit((result) => {
        exitResult = result;
      });

      stdout.queue.push('chunk-1');
      stdout.emitReadable();
      expect(received).toEqual(['stdout:chunk-1']);

      // Process exits while write is in flight; idle deadline must not fire during the write.
      emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(EXIT_OUTPUT_DRAIN_MS + 100);
      expect(exitResult).toBeUndefined();

      // Settling the write starts a fresh idle deadline.
      gate.resolve();
      await vi.advanceTimersByTimeAsync(EXIT_OUTPUT_DRAIN_MS - 10);
      expect(exitResult).toBeUndefined();

      await vi.advanceTimersByTimeAsync(10);
      expect(exitResult).toEqual({ code: 0, signal: null, outputIncomplete: true });
      expect(stdout.destroyed).toBe(true);
      expect(stderr.destroyed).toBe(true);
      expect(stdout.readableListenerCount()).toBe(0);
      expect(stderr.readableListenerCount()).toBe(0);

      // Late chunks after cancellation must never be read or delivered.
      const readsBefore = stdout.readCalls;
      stdout.queue.push('late');
      stdout.emitReadable();
      expect(stdout.readCalls).toBe(readsBefore);
      expect(received).toEqual(['stdout:chunk-1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards awaited handler errors and caps post-exit drain at MAX_EXIT_DRAIN_CHARS', async () => {
    const { platform, stdout, emit } = createFakeSpawnerPlatform();
    const child = new NodeSpawner(platform).spawn({
      command: 'echo cap',
      cwd: process.cwd(),
      env: {},
      detached: false,
    });

    const errors: unknown[] = [];
    child.onError((err) => {
      errors.push(err);
    });

    const received: number[] = [];
    child.onOutputAwaited?.(async (chunk) => {
      received.push(chunk.length);
      if (received.length === 1) throw new Error('write failed');
    });

    let exitResult: unknown;
    child.onExit((result) => {
      exitResult = result;
    });

    emit('exit', 0, null);
    stdout.queue.push('a'.repeat(MAX_EXIT_DRAIN_CHARS), 'should-not-drain');
    stdout.emitReadable();

    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('write failed');
    expect(received).toEqual([MAX_EXIT_DRAIN_CHARS]);
    expect(exitResult).toEqual({ code: 0, signal: null, outputIncomplete: true });
    expect(stdout.queue).toEqual(['should-not-drain']);
  });
});
