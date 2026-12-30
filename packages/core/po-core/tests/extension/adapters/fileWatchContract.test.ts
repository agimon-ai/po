import type { PoFileWatchService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { ExecutionEnv, FileChange } from '@agimon-ai/po-contract/env';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { PO_FILE_WATCH_CONTRACT, PO_FS_CONTRACT, PO_SHELL_CONTRACT } from '../../../src/schemas/hostServiceContracts';
import { createFileWatchFactory } from '../../../src/server/fileWatchOwner';
import { PoServerScope } from '../../../src/server/serverScope';
import { createPoServerHost } from '../../../src/services/serverHost';
import { scopePlugin } from '../../support/effectPlugin';

const targets = [{ path: 'shared' }];
const context = BACKGROUND_CONTEXT;

function fixture() {
  const platform = createNodePlatform();
  const env = platform.env('/repo');
  const callbacks: ((change: FileChange) => void)[] = [];
  const stop = vi.fn(async () => undefined);
  env.watch = async (_, emit) => {
    callbacks.push(emit);
    return { ok: true, value: { mode: 'native', stop } };
  };
  return {
    platform: { ...platform, env: () => env },
    env,
    stop,
    emit: () => callbacks.forEach((cb) => cb({ kind: 'overflow' })),
  };
}

it('isolates plugin grants and drains subscriptions on rollback and unload', async () => {
  const { platform, stop, emit } = fixture();
  const scope = await PoServerScope.open('session');
  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', sessionId: 's', workspaceId: 'w', cwd: '/repo', onNotice: vi.fn() },
  });
  await scope.serve({ host, platform });
  const services: PoFileWatchService[] = [];
  const files: unknown[] = [];
  const listeners = [vi.fn(), vi.fn(), vi.fn()];
  const installed = await scope.install(
    listeners.map((listener, index) =>
      scopePlugin(
        'reader-' + index,
        async (view) => {
          const service = view.resolve(PO_FILE_WATCH_CONTRACT)!;
          expect(view.resolve(PO_FILE_WATCH_CONTRACT)).toBe(service);
          const fs = view.resolve(PO_FS_CONTRACT)!;
          expect('watch' in fs).toBe(false);
          expect({ ...fs }).toMatchObject({ id: 'node:local', cwd: '/repo' });
          expect(view.resolve(PO_SHELL_CONTRACT)).toBe(fs);
          const tracked: typeof fs = Object.create(fs);
          tracked.absolutePath = vi.fn((file, ctx) => fs.absolutePath(file, ctx));
          expect((await tracked.absolutePath('shared', context)).ok).toBe(true);
          expect((await fs.absolutePath('shared', context)).ok).toBe(true);
          expect(tracked.absolutePath).toHaveBeenCalledOnce();
          files[index] = fs;
          services[index] = service;
          expect((await service.watch(targets, listener, context)).ok).toBe(true);
          if (index === 2) throw new Error('rollback');
        },
        { inject: [PO_FILE_WATCH_CONTRACT, PO_FS_CONTRACT, PO_SHELL_CONTRACT] },
      ),
    ),
  );
  expect(installed).toEqual(['reader-0', 'reader-1']);
  expect(files[0]).toBe(files[1]);
  expect(stop).toHaveBeenCalledOnce();
  const draining = services[0]!.releaseAll();
  emit();
  await draining;
  expect(listeners[0]).not.toHaveBeenCalled();
  expect(listeners[1]).toHaveBeenCalledOnce();
  expect(listeners[2]).not.toHaveBeenCalled();
  const result = await services[0]!.watch(targets, listeners[0]!, context);
  if (!result.ok) throw result.error;
  const released = result.value.release();
  expect(result.value.stop(context)).toBe(released);
  expect(result.value[Symbol.asyncDispose]()).toBe(released);
  await released;
  await scope.dispose();
  emit();
  expect(listeners[1]).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledTimes(4);
  await expect(services[1]!.watch(targets, vi.fn(), context)).rejects.toThrow('expired');
});

it('awaits a late handle even when the host ignores cancellation', async () => {
  const { env, stop } = fixture();
  type WatchResult = Awaited<ReturnType<ExecutionEnv['watch']>>;
  let finish!: (result: WatchResult) => void;
  const pending = new Promise<WatchResult>((resolve) => {
    finish = resolve;
  });
  let signal: AbortSignal | undefined;
  env.watch = (_, _emit, request) => {
    signal = request.abortSignal;
    return pending;
  };
  let dispose!: () => void | Promise<void>;
  const service = createFileWatchFactory(env).forCaller(
    'reader',
    () => true,
    (cleanup) => {
      dispose = cleanup;
    },
  );
  const acquisition = service.watch(targets, vi.fn(), context);
  const drained = dispose();
  expect(signal?.aborted).toBe(true);
  finish({ ok: true, value: { mode: 'polling', stop } });
  await drained;
  expect(stop).toHaveBeenCalledWith(context);
  expect(await acquisition).toMatchObject({ ok: false, error: { code: 'aborted' } });
});

it('revokes a live projection on withdrawal even if the same factory returns', async () => {
  const { env, stop, emit } = fixture();
  const scope = await PoServerScope.open('host');
  const factory = createFileWatchFactory(env);
  const withdraw = await scope.bind<unknown>(PO_FILE_WATCH_CONTRACT, factory);
  let resolve!: () => PoFileWatchService;
  await scope.install([
    scopePlugin(
      'reader',
      (view) => {
        resolve = () => view.resolve(PO_FILE_WATCH_CONTRACT)!;
      },
      { level: 'host' },
    ),
  ]);
  const first = resolve();
  const listener = vi.fn();
  await first.watch(targets, listener, context);
  await withdraw();
  emit();
  expect(listener).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledOnce();
  await scope.bind<unknown>(PO_FILE_WATCH_CONTRACT, factory);
  await expect(first.watch(targets, listener, context)).rejects.toThrow('expired');
  expect(resolve()).not.toBe(first);
  await scope.dispose();
});
