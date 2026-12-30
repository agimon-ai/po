import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePhysicalWatchRegistry, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createWatcherService,
  outsideNodeModules,
  type WatchChangeSource,
} from '../../src/builders/server/watcherService';
import { fakeDirectoryWatch } from '../helpers/directoryWatch';

const { watched, watch } = fakeDirectoryWatch();

// Native delivery is OS-dependent. Test delivered-event debounce/filtering here;
// isolated watched-reload acceptance covers the actual filesystem adapter separately.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  watched.clear();
});

describe('createWatcherService', () => {
  it('shares a physical watch with the environment and drains only its own subscription', async () => {
    vi.useRealTimers();
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-cli-watch-'));
    const registry = createNodePhysicalWatchRegistry({ idleMs: 0 });
    const env = new NodeExecutionEnv({ cwd, watch: { registry, mode: 'native' } });
    const service = createWatcherService({
      watch: registry.directoryWatch,
      exists: async () => true,
      onNotice: vi.fn(),
      onChange: vi.fn(),
    });
    try {
      const result = await env.watch([{ path: cwd }], vi.fn(), BACKGROUND_CONTEXT);
      if (!result.ok) throw result.error;
      try {
        const before = registry.stats();
        service.add({ path: cwd });
        await vi.waitFor(() => expect(registry.stats().sharedHits).toBe(before.sharedHits + 1));
        expect(registry.stats().opens).toBe(before.opens);
        await service.close();
        expect(registry.stats().logicalSubscriptions).toBe(before.logicalSubscriptions);
      } finally {
        await result.value.stop(BACKGROUND_CONTEXT);
      }
      expect(registry.stats().logicalSubscriptions).toBe(0);
    } finally {
      await service.close();
      await registry.shutdown();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('discards removed generations and drains even retired iterators before close resolves', async () => {
    const onChange = vi.fn();
    const gate = Promise.withResolvers<void>();
    const started = vi.fn();
    const done = vi.fn();
    const service = createWatcherService({
      exists: async () => true,
      onChange,
      onNotice: vi.fn(),
      async *watch(_directory, { signal }) {
        started();
        try {
          yield { filename: 'first' };
          await gate.promise;
          yield { filename: 'late' };
        } finally {
          done(signal.aborted);
        }
      },
    });
    const target = { path: 'root' };
    service.add(target);
    await vi.advanceTimersByTimeAsync(0);
    service.remove(target.path);
    await vi.advanceTimersByTimeAsync(301);
    expect(onChange).not.toHaveBeenCalled();
    service.add(target);
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveBeenCalledTimes(2);
    const closed = vi.fn();
    const closing = service.close().then(closed);
    await vi.advanceTimersByTimeAsync(301);
    expect(closed).not.toHaveBeenCalled();
    gate.resolve();
    await closing;
    await vi.advanceTimersByTimeAsync(301);
    expect(done.mock.calls).toEqual([[true], [true]]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not attach an obsolete existence check after re-adding the same target', async () => {
    const gate = Promise.withResolvers<boolean>();
    const exists = vi.fn(async () => false).mockImplementationOnce(() => gate.promise);
    const service = createWatcherService({ watch, exists, onChange: vi.fn(), onNotice: vi.fn() });
    const target = { path: 'root' };
    service.add(target);
    service.remove(target.path);
    service.add(target);
    gate.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(watched.size).toBe(0);
    await service.close();
  });

  it('reports one settled change per burst and ignores excluded paths', async () => {
    const root = 'root';
    let changes = 0;
    const watcher = createWatcherService({
      watch,
      onChange: () => changes++,
      onNotice: () => undefined,
      exists: async (directory) => directory === root,
      settleMs: 100,
      revalidateMs: 60_000,
    });
    watcher.add({ path: root, recursive: true, include: outsideNodeModules });
    watcher.add({ path: path.join(root, 'missing') });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const change = watched.get(root)!;
      change(path.join('node_modules', 'ignored.js'));
      await vi.advanceTimersByTimeAsync(300);
      expect(changes).toBe(0);

      for (let index = 0; index < 5; index++) change(`file${index}.js`);
      await vi.advanceTimersByTimeAsync(400);
      expect(changes).toBe(1);
    } finally {
      await watcher.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('classifies pointer-only bursts without hiding edits or app publications in mixed bursts', async () => {
    const sources: WatchChangeSource[] = [];
    const watcher = createWatcherService({
      watch,
      onChange: (source) => sources.push(source),
      onNotice: () => undefined,
      exists: async () => true,
      settleMs: 50,
    });
    watcher.add({ path: 'sync', source: (file) => (file === 'current.json' ? 'sync-pointer' : 'watch') });
    watcher.add({ path: 'packages' });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const pointer = watched.get('sync')!;
      pointer('current.json');
      pointer('current.json');
      await vi.advanceTimersByTimeAsync(100);
      expect(sources).toEqual(['sync-pointer']);
      watched.get('packages')!('edited.ts');
      pointer('current.json');
      await vi.advanceTimersByTimeAsync(100);
      pointer('current.json');
      pointer('app-ios.json');
      await vi.advanceTimersByTimeAsync(100);
      expect(sources).toEqual(['sync-pointer', 'watch', 'watch']);
    } finally {
      await watcher.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('stays quiet on ticks while every watch is healthy, and reports once when a missing directory appears', async () => {
    const root = 'root';
    const later = path.join(root, 'later');
    const existing = new Set([root]);
    const sources: WatchChangeSource[] = [];
    const watcher = createWatcherService({
      watch,
      onChange: (source) => sources.push(source),
      onNotice: () => undefined,
      exists: async (directory) => existing.has(directory),
      settleMs: 50,
      revalidateMs: 100,
    });
    watcher.add({ path: root });
    watcher.add({ path: later });
    try {
      await vi.advanceTimersByTimeAsync(350);
      expect(sources).toEqual([]);

      existing.add(later);
      await vi.advanceTimersByTimeAsync(350);
      expect(sources.filter((source) => source === 'revalidate')).toEqual(['revalidate']);
    } finally {
      await watcher.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('ref-counts add/remove and stops watch handles and revalidation timers on last release', async () => {
    let existsCalls = 0;
    const watcher = createWatcherService({
      watch,
      onChange: () => undefined,
      onNotice: () => undefined,
      exists: async () => {
        existsCalls += 1;
        return true;
      },
      revalidateMs: 100,
    });
    try {
      watcher.add({ path: 'shared' });
      watcher.add({ path: 'shared' });
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.size).toBe(1);

      watcher.remove('shared');
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.size).toBe(1);

      watcher.remove('shared');
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.size).toBe(0);
      const afterRelease = existsCalls;
      await vi.advanceTimersByTimeAsync(500);
      expect(existsCalls).toBe(afterRelease);

      watcher.add({ path: 'shared' });
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.size).toBe(1);
    } finally {
      await watcher.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('serializes slow revalidations with a single-flight guard', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let release: (() => void) | undefined;
    let callCount = 0;
    const watcher = createWatcherService({
      watch,
      onChange: () => undefined,
      onNotice: () => undefined,
      exists: async () => {
        callCount += 1;
        if (callCount === 1) return false;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        inFlight -= 1;
        return false;
      },
      revalidateMs: 50,
    });
    try {
      watcher.add({ path: 'missing' });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(250);
      expect(maxInFlight).toBe(1);
      expect(inFlight).toBe(1);
      release?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(inFlight).toBe(0);
    } finally {
      await watcher.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('returns to zero active watches across 1,000 workspace add/remove cycles', async () => {
    const watcher = createWatcherService({
      watch,
      onChange: () => undefined,
      onNotice: () => undefined,
      exists: async () => true,
      revalidateMs: 100,
    });
    try {
      for (let i = 0; i < 1_000; i += 1) {
        const dir = `workspace-${i}`;
        watcher.add({ path: dir });
        watcher.remove(dir);
      }
      await vi.advanceTimersByTimeAsync(200);
      expect(watched.size).toBe(0);
    } finally {
      await watcher.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('does not attach a stale target after remove and re-add while exists is pending', async () => {
    const resolvers: ((ok: boolean) => void)[] = [];
    const watcher = createWatcherService({
      watch,
      onChange: () => undefined,
      onNotice: () => undefined,
      exists: () =>
        new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        }),
      revalidateMs: 60_000,
    });
    try {
      const first = { path: 'readded', include: () => false };
      const second = { path: 'readded', include: () => true };
      watcher.add(first);
      watcher.remove('readded');
      watcher.add(second);
      resolvers[0]?.(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.size).toBe(0);
      resolvers[1]?.(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.size).toBe(1);
    } finally {
      await watcher.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });
});
