import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HostRuntime } from '@agimon-ai/po-contract';
import { Deferred, Effect, Exit, Fiber } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createNodePlatform, NodeHostRuntimeLive } from '../src/services/nodePlatform';

function fixture(source: string) {
  const message = Deferred.makeUnsafe<unknown, Error>();
  const closed = Deferred.makeUnsafe<void>();
  const onClose = vi.fn((_code: number | null, _signal: string | null) => {
    Deferred.doneUnsafe(closed, Effect.void);
  });
  const output: Uint8Array[] = [];
  const start = createNodePlatform().ipcWorkers.start({
    cwd: import.meta.dirname,
    environment: { IPC_ALLOWED: 'yes' },
    source,
    onMessage: (value) => Deferred.doneUnsafe(message, Effect.succeed(value)),
    onError: (error) => Deferred.doneUnsafe(message, Effect.fail(error)),
    onOutput: (chunk) => output.push(chunk),
    onClose,
  });
  return { start, message, closed, onClose, output };
}

describe('host IPC workers', () => {
  it('binds the same capability through the Layer and plain platform', async () => {
    const runtime = await Effect.runPromise(Effect.provide(HostRuntime, NodeHostRuntimeLive()));
    expect(runtime.ipcWorkers).toBe(createNodePlatform().ipcWorkers);
  });

  it('keeps package source separate from data, supplies only admitted environment and drains both streams', async () => {
    const test = fixture(
      `process.on('message', value => {
        process.stdout.write('out');
        process.stderr.write('err');
        process.send({value, cwd:process.cwd(), allowed:process.env.IPC_ALLOWED, inherited:process.env.VITEST, electron:process.env.ELECTRON_RUN_AS_NODE}, () => process.exit(0));
      });`,
    );
    const value = { text: 'round-trip' };
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* test.start;
          yield* worker.send(value);
          yield* Deferred.await(test.closed);
          expect(Exit.isFailure(yield* Effect.exit(worker.send(value)))).toBe(true);
          return yield* Deferred.await(test.message);
        }).pipe(Effect.timeout(4000)),
      ),
    );
    expect(result).toEqual({ value, cwd: import.meta.dirname, allowed: 'yes', electron: '1' });
    expect(test.onClose).toHaveBeenCalledExactlyOnceWith(0, null);
    const output = Buffer.concat(test.output).toString();
    expect(output).toContain('out');
    expect(output).toContain('err');
  });

  it('does not inherit the host coverage directory implicitly', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ipc-coverage-'));
    vi.stubEnv('NODE_V8_COVERAGE', directory);
    try {
      const test = fixture('process.send(process.env.NODE_V8_COVERAGE ?? null);');
      const value = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* test.start;
            yield* Deferred.await(test.closed);
            return yield* Deferred.await(test.message);
          }).pipe(Effect.timeout(4000)),
        ),
      );
      expect(value).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('bounds disposal when a descendant holds both output pipes open', async () => {
    const test = fixture(
      `import { spawn } from 'node:child_process';
      const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], {
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      descendant.once('spawn', () => process.send('ready'));
      setInterval(() => {}, 1000);`,
    );
    const started = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* test.start;
          yield* Deferred.await(test.message).pipe(Effect.timeout(4000));
          return performance.now();
        }),
      ),
    );
    expect(test.onClose).toHaveBeenCalledOnce();
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it('waits for an uncooperative worker on interruption before returning', async () => {
    const test = fixture("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready');");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(Effect.scoped(test.start.pipe(Effect.andThen(Effect.never))));
          yield* Deferred.await(test.message).pipe(Effect.timeout(4000));
          yield* Fiber.interrupt(fiber);
          expect(test.onClose).toHaveBeenCalledOnce();
          if (process.platform !== 'win32') expect(test.onClose).toHaveBeenCalledWith(null, 'SIGKILL');
        }),
      ),
    );
    expect(test.onClose).toHaveBeenCalledOnce();
  });
});
