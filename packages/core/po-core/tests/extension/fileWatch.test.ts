import type { PoFileWatchLease, PoFileWatchService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { FileError, type FileChange, type FileSystem, type ExecutionEnv } from '@agimon-ai/po-contract/env';
import { Effect, Fiber } from 'effect';
import { expect, expectTypeOf, it, vi } from 'vitest';

import {
  PO_FILE_WATCH_CONTRACT,
  PO_FILE_WATCH_SERVICE,
  PO_HOST_SERVICE_CONTRACTS,
  watchFilesScoped,
} from '../../src/exports/serverPlugin';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const release = vi.fn(async () => {});
  const lease: PoFileWatchLease = { mode: 'native', release, stop: release, [Symbol.asyncDispose]: release };
  const watch = vi.fn<PoFileWatchService['watch']>().mockResolvedValue({ ok: true, value: lease });
  const service = { watch, releaseAll: vi.fn(async () => {}) };
  const changed = vi.fn<(event: FileChange) => void>();
  const acquire = watchFilesScoped(service, [{ path: '/root' }], changed, BACKGROUND_CONTEXT);
  return { acquire, changed, watch, lease, release, service };
}

it('registers a host watch service separate from filesystem I/O', () => {
  expect(PO_FILE_WATCH_SERVICE).toBe('po/file-watch');
  expect(PO_FILE_WATCH_CONTRACT.scope).toBe('host');
  expect(PO_HOST_SERVICE_CONTRACTS).toContain(PO_FILE_WATCH_CONTRACT);
  expectTypeOf<FileSystem>().not.toHaveProperty('watch');
  expectTypeOf<ExecutionEnv>().toHaveProperty('watch');
});

it('shares one teardown across explicit release, stop, async disposal and scope exit', async () => {
  const { acquire, changed, watch, release, service } = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(acquire, (lease) =>
        Effect.promise(async () => {
          await using subscription = lease;
          const notify = watch.mock.calls[0]![1];
          notify({ kind: 'overflow' });
          const done = subscription.release();
          notify({ kind: 'overflow' });
          expect(changed).toHaveBeenCalledTimes(1);
          expect(subscription.stop(BACKGROUND_CONTEXT)).toBe(done);
          expect(subscription[Symbol.asyncDispose]()).toBe(done);
        }),
      ),
    ),
  );
  expect(release).toHaveBeenCalledTimes(1);
  expect(service.releaseAll).not.toHaveBeenCalled();
});

it('releases on scope exit without explicit disposal', async () => {
  const { acquire, release } = fixture();
  await Effect.runPromise(Effect.scoped(acquire));
  expect(release).toHaveBeenCalledTimes(1);
});

it('preserves typed watch errors', async () => {
  const { acquire, watch, release } = fixture();
  const error = new FileError({ code: 'invalid', message: 'bad target' });
  watch.mockResolvedValue({ ok: false, error });
  expect(await Effect.runPromise(Effect.flip(Effect.scoped(acquire)))).toBe(error);
  expect(release).not.toHaveBeenCalled();
});

it('aborts pending acquisition and drains a late lease before interruption completes', async () => {
  const { acquire, watch, changed, lease, release } = fixture();
  const started = deferred<void>();
  const aborted = deferred<void>();
  const pending = deferred<Awaited<ReturnType<typeof watch>>>();
  const draining = deferred<void>();
  const drained = deferred<void>();
  release.mockImplementation(() => {
    draining.resolve();
    return drained.promise;
  });
  watch.mockImplementation((_targets, _notify, context) => {
    context.abortSignal?.addEventListener('abort', () => aborted.resolve());
    started.resolve();
    return pending.promise;
  });
  const fiber = Effect.runFork(Effect.scoped(acquire));
  await started.promise;
  let exited = false;
  const interrupted = Effect.runPromise(Fiber.interrupt(fiber)).then(() => {
    exited = true;
  });
  await aborted.promise;
  watch.mock.calls[0]![1]({ kind: 'overflow' });
  expect(changed).not.toHaveBeenCalled();
  pending.resolve({ ok: true, value: lease });
  await draining.promise;
  expect(exited).toBe(false);
  drained.resolve();
  await interrupted;
  expect(release).toHaveBeenCalledTimes(1);
});
