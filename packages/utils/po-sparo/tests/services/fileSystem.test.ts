import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { nodeFileSystem } from '../../src/bin/nodeAdapters.js';
import { createPoFsAdapter, hasCode, ScopedFileSystem, type PoFileSystem } from '../../src/services/fileSystem.js';
import { WorktreeStateStore } from '../../src/services/WorktreeStateStore.js';

interface Context {
  abortSignal: AbortSignal;
}

/** PoFs returns Result, including not_found and unknown with an EEXIST cause. */
function poFs(): PoFileSystem<Context> {
  const result = async <T>(action: () => Promise<T>) => {
    try {
      return { ok: true as const, value: await action() };
    } catch (cause) {
      const error = Object.assign(new Error('PoFs failure', { cause }), {
        code: hasCode(cause, 'ENOENT') ? 'not_found' : 'unknown',
      });
      return { ok: false as const, error };
    }
  };
  return {
    absolutePath: (file, context) => result(() => nodeFileSystem.absolutePath(file, context.abortSignal)),
    joinPath: (parts, context) => result(() => nodeFileSystem.joinPath(parts, context.abortSignal)),
    readTextFile: (file, context) => result(() => nodeFileSystem.readTextFile(file, context.abortSignal)),
    writeFile: (file, content, context) =>
      result(() => nodeFileSystem.writeFile(file, String(content), context.abortSignal)),
    exists: (file, context) => result(() => nodeFileSystem.exists(file, context.abortSignal)),
    createDir: (file, options, context) =>
      result(() => nodeFileSystem.createDir(file, options?.recursive ?? true, context.abortSignal)),
    remove: (file, _options, context) => result(() => nodeFileSystem.remove(file, context.abortSignal)),
  };
}

describe('PoFs adapter', () => {
  it('unwraps Result, requests exclusive mkdir and preserves error causes for lock contention', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sparo-pofs-'));
    try {
      const adapter = createPoFsAdapter(poFs(), (abortSignal) => ({ abortSignal }));
      const signal = new AbortController().signal;
      const store = new WorktreeStateStore(new ScopedFileSystem(adapter, signal), signal);
      expect(await store.read(dir)).toBeUndefined();
      let active = 0;
      let maximum = 0;
      const work = () =>
        store.withLock(dir, async () => {
          maximum = Math.max(maximum, ++active);
          await new Promise((resolve) => setTimeout(resolve, 20));
          active--;
        });
      await Promise.all([work(), work()]);
      expect(maximum).toBe(1);
      expect(await adapter.exists(path.join(dir, 'sparo/lock'), signal)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('aborts lock waits promptly and releases an acquired lock even after cancellation', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sparo-abort-'));
    try {
      const adapter = createPoFsAdapter(poFs(), (abortSignal) => ({ abortSignal }));
      const controller = new AbortController();
      const store = new WorktreeStateStore(new ScopedFileSystem(adapter, controller.signal), controller.signal);
      const live = new AbortController().signal;
      await adapter.createDir(path.join(dir, 'sparo/lock'), true, live);
      const waiting = store.withLock(dir, async () => 'never');
      setTimeout(() => controller.abort(new Error('stop waiting')), 10);
      await expect(waiting).rejects.toThrow('stop waiting');
      await adapter.remove(path.join(dir, 'sparo/lock'), live);
      const owner = new AbortController();
      const owned = new WorktreeStateStore(new ScopedFileSystem(adapter, owner.signal), owner.signal);
      await expect(
        owned.withLock(dir, async () => {
          owner.abort(new Error('stop action'));
          throw owner.signal.reason;
        }),
      ).rejects.toThrow('stop action');
      expect(await adapter.exists(path.join(dir, 'sparo/lock'), live)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
