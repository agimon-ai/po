import type { FileSystem } from '@agimon-ai/po-core/platform';
import {
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_REGISTRIES_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  type PoHostNetworkService,
  type ScopedHostRegistries,
  type PoHostProcessService,
  type PoHostTerminalService,
  type PoModuleLoaderService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Layer, Path } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { bindRunnerEffects, type RunnerEffects } from '../../../src/services/runnerEffects';
import {
  emitRunnerWarning,
  requireRunnerHostPlatform,
  runExecFile,
  toError,
  tryResolveRunnerHostPlatformFromEffects,
  tryResolveRunnerHostPlatformFromScope,
  type PoHostRuntimeService,
  type RunnerExtendedProcessSpawner,
  type RunnerExtendedRawProcess,
  type RunnerHostPlatform,
} from '../../../src/services/runnerPlatform';
import { runnerEffectsForTest } from '../../doubles';
import { createTestRunnerPlatform } from '../../helpers/platform';

interface FakeStream {
  readonly stream: NonNullable<RunnerExtendedRawProcess['stdout']>;
  emitData(chunk: Uint8Array): void;
  listenerCount(event: string): number;
}

function createFakeStream(): FakeStream {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    emitData(chunk) {
      for (const listener of Array.from(listeners.get('data') ?? [])) {
        listener(chunk);
      }
    },
    listenerCount(event) {
      return listeners.get(event)?.size ?? 0;
    },
    stream: {
      on(event: string, listener: (...args: unknown[]) => void) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
      },
      off(event: string, listener: (...args: unknown[]) => void) {
        listeners.get(event)?.delete(listener);
      },
    } as unknown as NonNullable<RunnerExtendedRawProcess['stdout']>,
  };
}

interface FakeChildHandle {
  readonly child: RunnerExtendedRawProcess;
  readonly stdout: FakeStream | undefined;
  readonly stderr: FakeStream | undefined;
  readonly kills: (string | number | undefined)[];
  emitError(error: Error): void;
  emitClose(code: number | null, signal: string | null): void;
  listenerCount(event: string): number;
}

function createFakeChild(options?: { readonly omitStreams?: boolean }): FakeChildHandle {
  const stdout = options?.omitStreams ? undefined : createFakeStream();
  const stderr = options?.omitStreams ? undefined : createFakeStream();
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const kills: (string | number | undefined)[] = [];

  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of Array.from(listeners.get(event) ?? [])) {
      listener(...args);
    }
  };

  const child = {
    stdout: stdout?.stream,
    stderr: stderr?.stream,
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(listener);
    },
    kill(signal?: string | number) {
      kills.push(signal);
      return true;
    },
  } as unknown as RunnerExtendedRawProcess;

  return {
    child,
    stdout,
    stderr,
    kills,
    emitError: (error) => emit('error', error),
    emitClose: (code, signal) => emit('close', code, signal),
    listenerCount: (event) => listeners.get(event)?.size ?? 0,
  };
}

function makeEffects(layers: readonly Layer.Layer<never>[]): RunnerEffects {
  const combined = layers.length === 0 ? Layer.empty : layers.reduce((acc, next) => Layer.merge(acc, next));
  return Effect.runSync(Effect.scoped(bindRunnerEffects.pipe(Effect.provide(combined))));
}

function makeScope(entries: ReadonlyMap<unknown, unknown>): Pick<PoServerScopeService, 'resolve'> {
  return {
    resolve: ((tag: unknown) => entries.get(tag)) as PoServerScopeService['resolve'],
  };
}

const encoder = new TextEncoder();

describe('runnerPlatform', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('tryResolveRunnerHostPlatformFromEffects', () => {
    const base = createTestRunnerPlatform();

    it('returns undefined when any required capability is missing', () => {
      const pathLayer = Layer.succeed(Path.Path, base.path);
      const runtimeLayer = Layer.succeed(PO_HOST_RUNTIME_CONTRACT, base.hostRuntime);
      const processLayer = Layer.succeed(PO_HOST_PROCESS_CONTRACT, base.hostProcess);
      const fsLayer = Layer.succeed(PO_FS_CONTRACT, base.fs);

      expect(
        tryResolveRunnerHostPlatformFromEffects(makeEffects([runtimeLayer, processLayer, fsLayer])),
      ).toBeUndefined();
      expect(tryResolveRunnerHostPlatformFromEffects(makeEffects([pathLayer, processLayer, fsLayer]))).toBeUndefined();
      expect(tryResolveRunnerHostPlatformFromEffects(makeEffects([pathLayer, runtimeLayer, fsLayer]))).toBeUndefined();
      expect(
        tryResolveRunnerHostPlatformFromEffects(makeEffects([pathLayer, runtimeLayer, processLayer])),
      ).toBeUndefined();
    });

    it('resolves required capabilities without optional capabilities and honors overrideFs', () => {
      const overrideFs = { ...base.fs } as FileSystem;
      const effects = makeEffects([
        Layer.succeed(Path.Path, base.path),
        Layer.succeed(PO_HOST_RUNTIME_CONTRACT, base.hostRuntime),
        Layer.succeed(PO_HOST_PROCESS_CONTRACT, base.hostProcess),
      ]);

      const resolved = tryResolveRunnerHostPlatformFromEffects(effects, overrideFs);
      expect(resolved).toBeDefined();
      expect(resolved?.path).toBe(base.path);
      expect(resolved?.fs).toBe(overrideFs);
      expect(resolved?.hostRuntime).toBe(base.hostRuntime);
      expect(resolved?.hostProcess).toBe(base.hostProcess);
      expect('hostNetwork' in (resolved ?? {})).toBe(false);
      expect('hostRegistries' in (resolved ?? {})).toBe(false);
      expect('moduleLoader' in (resolved ?? {})).toBe(false);
      expect('hostTerminal' in (resolved ?? {})).toBe(false);
    });

    it('includes optional capabilities when published in the Effect context', () => {
      const hostNetwork = {} as PoHostNetworkService;
      const hostRegistries = {} as ScopedHostRegistries;
      const moduleLoader = {} as PoModuleLoaderService;
      const hostTerminal = { emitWarning: vi.fn() } as unknown as PoHostTerminalService;
      const effects = makeEffects([
        Layer.succeed(Path.Path, base.path),
        Layer.succeed(PO_HOST_RUNTIME_CONTRACT, base.hostRuntime),
        Layer.succeed(PO_HOST_PROCESS_CONTRACT, base.hostProcess),
        Layer.succeed(PO_FS_CONTRACT, base.fs),
        Layer.succeed(PO_HOST_NETWORK_CONTRACT, hostNetwork),
        Layer.succeed(PO_HOST_REGISTRIES_CONTRACT, hostRegistries),
        Layer.succeed(PO_MODULE_LOADER_CONTRACT, moduleLoader),
        Layer.succeed(PO_HOST_TERMINAL_CONTRACT, hostTerminal),
      ]);

      const resolved = tryResolveRunnerHostPlatformFromEffects(effects);
      expect(resolved).toEqual({
        path: base.path,
        fs: base.fs,
        hostRuntime: base.hostRuntime,
        hostProcess: base.hostProcess,
        hostNetwork,
        hostRegistries,
        moduleLoader,
        hostTerminal,
      });
    });
  });

  describe('tryResolveRunnerHostPlatformFromScope', () => {
    const base = createTestRunnerPlatform();

    it('returns undefined when Path or any required scope contract is missing', () => {
      const withPath = makeEffects([Layer.succeed(Path.Path, base.path)]);
      const withoutPath = makeEffects([]);
      const fullScope = makeScope(
        new Map<unknown, unknown>([
          [PO_HOST_RUNTIME_CONTRACT, base.hostRuntime],
          [PO_HOST_PROCESS_CONTRACT, base.hostProcess],
          [PO_FS_CONTRACT, base.fs],
        ]),
      );

      expect(tryResolveRunnerHostPlatformFromScope(fullScope, withoutPath)).toBeUndefined();
      expect(
        tryResolveRunnerHostPlatformFromScope(
          makeScope(
            new Map<unknown, unknown>([
              [PO_HOST_PROCESS_CONTRACT, base.hostProcess],
              [PO_FS_CONTRACT, base.fs],
            ]),
          ),
          withPath,
        ),
      ).toBeUndefined();
      expect(
        tryResolveRunnerHostPlatformFromScope(
          makeScope(
            new Map<unknown, unknown>([
              [PO_HOST_RUNTIME_CONTRACT, base.hostRuntime],
              [PO_FS_CONTRACT, base.fs],
            ]),
          ),
          withPath,
        ),
      ).toBeUndefined();
      expect(
        tryResolveRunnerHostPlatformFromScope(
          makeScope(
            new Map<unknown, unknown>([
              [PO_HOST_RUNTIME_CONTRACT, base.hostRuntime],
              [PO_HOST_PROCESS_CONTRACT, base.hostProcess],
            ]),
          ),
          withPath,
        ),
      ).toBeUndefined();
    });

    it('resolves required capabilities from scope, prefers overrideFs, and omits absent optional contracts', () => {
      const overrideFs = { ...base.fs } as FileSystem;
      const withPath = makeEffects([Layer.succeed(Path.Path, base.path)]);
      const scope = makeScope(
        new Map<unknown, unknown>([
          [PO_HOST_RUNTIME_CONTRACT, base.hostRuntime],
          [PO_HOST_PROCESS_CONTRACT, base.hostProcess],
        ]),
      );

      const resolved = tryResolveRunnerHostPlatformFromScope(scope, withPath, overrideFs);
      expect(resolved).toBeDefined();
      expect(resolved?.fs).toBe(overrideFs);
      expect('hostNetwork' in (resolved ?? {})).toBe(false);
      expect('hostRegistries' in (resolved ?? {})).toBe(false);
      expect('moduleLoader' in (resolved ?? {})).toBe(false);
      expect('hostTerminal' in (resolved ?? {})).toBe(false);
    });

    it('includes optional contracts when published in scope', () => {
      const hostNetwork = {} as PoHostNetworkService;
      const hostRegistries = {} as ScopedHostRegistries;
      const moduleLoader = {} as PoModuleLoaderService;
      const hostTerminal = { emitWarning: vi.fn() } as unknown as PoHostTerminalService;
      const withPath = makeEffects([Layer.succeed(Path.Path, base.path)]);
      const scope = makeScope(
        new Map<unknown, unknown>([
          [PO_HOST_RUNTIME_CONTRACT, base.hostRuntime],
          [PO_HOST_PROCESS_CONTRACT, base.hostProcess],
          [PO_FS_CONTRACT, base.fs],
          [PO_HOST_NETWORK_CONTRACT, hostNetwork],
          [PO_HOST_REGISTRIES_CONTRACT, hostRegistries],
          [PO_MODULE_LOADER_CONTRACT, moduleLoader],
          [PO_HOST_TERMINAL_CONTRACT, hostTerminal],
        ]),
      );

      const resolved = tryResolveRunnerHostPlatformFromScope(scope, withPath);
      expect(resolved).toEqual({
        path: base.path,
        fs: base.fs,
        hostRuntime: base.hostRuntime,
        hostProcess: base.hostProcess,
        hostNetwork,
        hostRegistries,
        moduleLoader,
        hostTerminal,
      });
    });
  });

  describe('requireRunnerHostPlatform', () => {
    it('throws with the caller name when platform is undefined', () => {
      expect(() => requireRunnerHostPlatform(undefined, 'TestCaller')).toThrow(
        'TestCaller requires an injected RunnerHostPlatform.',
      );
    });

    it('returns the injected platform when present', () => {
      const platform = createTestRunnerPlatform();
      expect(requireRunnerHostPlatform(platform, 'TestCaller')).toBe(platform);
    });
  });

  describe('emitRunnerWarning', () => {
    it('does not reject a late completion when the session terminal grant has expired', async () => {
      const expired = Object.assign(new Error('Service access expired.'), { _tag: 'HostGrantExpired' });
      const emitWarning = vi.fn().mockImplementationOnce(() => {
        throw expired;
      });
      const platform = {
        ...createTestRunnerPlatform(),
        hostTerminal: { emitWarning } as unknown as PoHostTerminalService,
      };
      await expect(
        Promise.reject(new Error('monitor stopped')).catch(() => emitRunnerWarning(platform, 'RMUX completion failed')),
      ).resolves.toBeUndefined();
      emitWarning.mockImplementationOnce(() => {
        throw new Error('terminal failure');
      });
      expect(() => emitRunnerWarning(platform, 'other')).toThrow('terminal failure');
    });
    it('is a safe no-op when platform, hostTerminal, or emitWarning is missing', () => {
      const base = createTestRunnerPlatform();
      const withoutTerminal: RunnerHostPlatform = {
        path: base.path,
        fs: base.fs,
        hostRuntime: base.hostRuntime as PoHostRuntimeService,
        hostProcess: base.hostProcess as PoHostProcessService,
      };
      const withoutEmitWarning: RunnerHostPlatform = {
        ...withoutTerminal,
        hostTerminal: {} as PoHostTerminalService,
      };

      expect(() => emitRunnerWarning(undefined, 'ignored')).not.toThrow();
      expect(() => emitRunnerWarning(withoutTerminal, 'ignored')).not.toThrow();
      expect(() => emitRunnerWarning(withoutEmitWarning, 'ignored')).not.toThrow();
    });

    it('forwards messages to hostTerminal.emitWarning when available', () => {
      const emitWarning = vi.fn();
      const base = createTestRunnerPlatform();
      const platform: RunnerHostPlatform = {
        ...base,
        hostTerminal: { emitWarning } as unknown as PoHostTerminalService,
      };

      emitRunnerWarning(platform, 'disk nearly full');
      expect(emitWarning).toHaveBeenCalledWith('disk nearly full');
    });
  });

  describe('toError', () => {
    it('returns Error instances unchanged and wraps non-Error values', () => {
      const original = new TypeError('boom');
      expect(toError(original)).toBe(original);
      expect(toError('string failure')).toBeInstanceOf(Error);
      expect(toError('string failure').message).toBe('string failure');
      expect(toError(42).message).toBe('42');
    });
  });

  describe('runExecFile', () => {
    it('collects zero, single, and multiple UTF-8 chunks and forwards optional cwd', async () => {
      const first = createFakeChild();
      const spawnFirst = vi.fn<RunnerExtendedProcessSpawner>(() => first.child);
      const firstPromise = runExecFile(spawnFirst, 'echo', ['hi'], {
        env: { A: '1' },
        effects: runnerEffectsForTest(),
      });

      expect(spawnFirst).toHaveBeenCalledWith('echo', ['hi'], {
        env: { A: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      first.emitClose(0, null);
      await expect(firstPromise).resolves.toEqual({ returnCode: 0, stdout: '', stderr: '' });

      const second = createFakeChild();
      const spawnSecond = vi.fn<RunnerExtendedProcessSpawner>(() => second.child);
      const secondPromise = runExecFile(spawnSecond, 'tool', ['--flag'], {
        cwd: '/work',
        env: {},
        effects: runnerEffectsForTest(),
      });

      expect(spawnSecond).toHaveBeenCalledWith('tool', ['--flag'], {
        cwd: '/work',
        env: {},
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      second.stdout?.emitData(encoder.encode('hello '));
      second.stdout?.emitData(encoder.encode('world'));
      second.stderr?.emitData(encoder.encode('warn'));
      second.emitClose(2, null);

      await expect(secondPromise).resolves.toEqual({
        returnCode: 2,
        stdout: 'hello world',
        stderr: 'warn',
      });
      expect(second.stdout?.listenerCount('data')).toBe(0);
      expect(second.stderr?.listenerCount('data')).toBe(0);
      expect(second.listenerCount('error')).toBe(0);
      expect(second.listenerCount('close')).toBe(0);
    });

    it('handles children without stdout/stderr streams', async () => {
      const fake = createFakeChild({ omitStreams: true });
      const spawn = vi.fn<RunnerExtendedProcessSpawner>(() => fake.child);
      const promise = runExecFile(spawn, 'quiet', [], { env: {}, effects: runnerEffectsForTest() });

      fake.emitClose(0, null);
      await expect(promise).resolves.toEqual({ returnCode: 0, stdout: '', stderr: '' });
    });

    it('rejects when terminated by a named or unknown signal', async () => {
      const sigChild = createFakeChild();
      const sigPromise = runExecFile(() => sigChild.child, 'sleep', ['10'], {
        env: {},
        effects: runnerEffectsForTest(),
      });
      sigChild.emitClose(null, 'SIGTERM');
      await expect(sigPromise).rejects.toMatchObject({
        message: 'sleep terminated by signal SIGTERM',
        signal: 'SIGTERM',
      });

      const unknownChild = createFakeChild();
      const unknownPromise = runExecFile(() => unknownChild.child, 'sleep', ['10'], {
        env: {},
        effects: runnerEffectsForTest(),
      });
      unknownChild.emitClose(null, null);
      await expect(unknownPromise).rejects.toMatchObject({
        message: 'sleep terminated by signal unknown',
        signal: null,
      });
    });

    it('rejects on stdout maxBuffer overflow, kills the child, and ignores later close events', async () => {
      const fake = createFakeChild();
      const promise = runExecFile(() => fake.child, 'cat', [], {
        env: {},
        maxBuffer: 4,
        effects: runnerEffectsForTest(),
      });

      fake.stdout?.emitData(encoder.encode('12345'));
      fake.emitClose(0, null);

      await expect(promise).rejects.toMatchObject({
        message: 'cat stdout maxBuffer length exceeded',
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      });
      expect(fake.kills).toEqual(['SIGTERM']);
      expect(fake.stdout?.listenerCount('data')).toBe(0);
    });

    it('rejects on stderr maxBuffer overflow, kills the child, and ignores later close events', async () => {
      const fake = createFakeChild();
      const promise = runExecFile(() => fake.child, 'cat', [], {
        env: {},
        maxBuffer: 3,
        effects: runnerEffectsForTest(),
      });

      fake.stderr?.emitData(encoder.encode('abcd'));
      fake.emitClose(1, null);

      await expect(promise).rejects.toMatchObject({
        message: 'cat stderr maxBuffer length exceeded',
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      });
      expect(fake.kills).toEqual(['SIGTERM']);
      expect(fake.stderr?.listenerCount('data')).toBe(0);
    });

    it('rejects on child error and settles only once on duplicate error or close events', async () => {
      const fake = createFakeChild();
      const promise = runExecFile(() => fake.child, 'missing-bin', [], { env: {}, effects: runnerEffectsForTest() });
      const spawnError = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

      fake.emitError(spawnError);
      fake.emitError(new Error('second error'));
      fake.emitClose(1, null);

      await expect(promise).rejects.toBe(spawnError);
      expect(fake.kills).toEqual(['SIGTERM']);
    });

    it('aborts with ETIMEDOUT when timeoutMs elapses and clears the timer on early exit', async () => {
      vi.useFakeTimers();

      const timedOutChild = createFakeChild();
      let capturedSignal: AbortSignal | undefined;
      const spawnTimedOut: RunnerExtendedProcessSpawner = (_binary, _args, options) => {
        capturedSignal = options.signal;
        return timedOutChild.child;
      };

      const timeoutPromise = runExecFile(spawnTimedOut, 'slow-cmd', [], {
        env: {},
        timeoutMs: 250,
        effects: runnerEffectsForTest(),
      });

      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      vi.advanceTimersByTime(250);
      expect(capturedSignal?.aborted).toBe(true);
      expect(capturedSignal?.reason).toMatchObject({
        message: 'slow-cmd timed out after 250ms',
        code: 'ETIMEDOUT',
      });

      timedOutChild.emitError(capturedSignal?.reason as Error);
      await expect(timeoutPromise).rejects.toMatchObject({
        message: 'slow-cmd timed out after 250ms',
        code: 'ETIMEDOUT',
      });

      const fastChild = createFakeChild();
      let fastSignal: AbortSignal | undefined;
      const fastPromise = runExecFile(
        (_binary, _args, options) => {
          fastSignal = options.signal;
          return fastChild.child;
        },
        'fast-cmd',
        [],
        { env: {}, timeoutMs: 250, effects: runnerEffectsForTest() },
      );

      fastChild.emitClose(0, null);
      await expect(fastPromise).resolves.toEqual({ returnCode: 0, stdout: '', stderr: '' });

      vi.advanceTimersByTime(500);
      expect(fastSignal?.aborted).toBe(false);
    });
  });
});
