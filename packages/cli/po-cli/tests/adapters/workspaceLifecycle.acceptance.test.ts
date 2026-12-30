import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBundlerService } from '../../src/builders/server/bundlerService';
import { createWorkspaceRootLifecycle, type RootWatchTarget } from '../../src/builders/server/runtime';
import { createWatcherService } from '../../src/builders/server/watcherService';
import { fakeDirectoryWatch } from '../helpers/directoryWatch';

const { watched, watch } = fakeDirectoryWatch();

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  watched.clear();
});

function createHarness(options: { protectedRoot?: string; exists?: (directory: string) => Promise<boolean> } = {}) {
  const isConfig = (file: string) => /\.ya?ml$/u.test(file);
  const exists = options.exists ?? (async () => true);
  const watcher = createWatcherService({
    watch,
    onChange: () => undefined,
    onNotice: () => undefined,
    exists,
    revalidateMs: 100,
  });
  const discoveryWatcher = createWatcherService({
    watch,
    onChange: () => undefined,
    onNotice: () => undefined,
    exists,
    revalidateMs: 100,
  });
  const packageWatchers = new Map<string, ReturnType<typeof createWatcherService>>();
  const packageNames = new Map<string, Promise<string | undefined>>();
  const declarationsByRoot = new Map<string, readonly string[]>();
  const repositoryContexts = new Map<string, { cleanup(): Promise<void> }>();
  const cleanupCounts = new Map<string, number>();
  const forgottenRoots: string[] = [];
  const forgottenScopes: string[] = [];
  const workspaces = new Map<string, string>();
  const servedWorkspaces = new Set<string>();
  const failedAdmissions = new Map<string, string>();
  const failedPackages = new Map<string, string[]>();

  const bundler = createBundlerService({
    environment: {},
    homeDirectory: '/tmp/po-home',
  });
  const realForgetRoot = bundler.forgetRoot;
  const realForgetScope = bundler.forgetScope;
  const trackedForgetRoot = (root: string) => {
    forgottenRoots.push(root);
    realForgetRoot(root);
  };
  const trackedForgetScope = (key: string) => {
    forgottenScopes.push(key);
    realForgetScope(key);
  };

  const lifecycle = createWorkspaceRootLifecycle({
    protectedRoot: options.protectedRoot,
    isConfig,
    watcher,
    discoveryWatcher,
    onRetainPackageRoot: (pkgRoot) => {
      if (packageWatchers.has(pkgRoot)) return;
      const pkgWatcher = createWatcherService({
        watch,
        onChange: () => undefined,
        onNotice: () => undefined,
        exists,
        revalidateMs: 100,
      });
      pkgWatcher.add({ path: pkgRoot, recursive: true });
      packageWatchers.set(pkgRoot, pkgWatcher);
      packageNames.set(pkgRoot, Promise.resolve(path.basename(pkgRoot)));
    },
    onReleasePackageRoot: (pkgRoot) => {
      packageNames.delete(pkgRoot);
      const pkgWatcher = packageWatchers.get(pkgRoot);
      if (pkgWatcher !== undefined) {
        packageWatchers.delete(pkgRoot);
        void pkgWatcher.close();
      }
    },
    onForgetRoot: trackedForgetRoot,
    onDeleteDeclarations: (root) => {
      declarationsByRoot.delete(root);
    },
    onCleanupRepositoryContext: (root) => {
      const ctx = repositoryContexts.get(root);
      if (ctx !== undefined) {
        repositoryContexts.delete(root);
        void ctx.cleanup();
      }
    },
  });

  const admit = (
    workspaceId: string,
    root: string,
    targets: readonly RootWatchTarget[],
    packageRoots: readonly string[],
    opts: { failAfterCompose?: boolean; wasRemembered?: boolean } = {},
  ) => {
    workspaces.set(workspaceId, root);
    declarationsByRoot.set(root, [workspaceId]);
    if (!repositoryContexts.has(root)) {
      repositoryContexts.set(root, {
        cleanup: async () => {
          cleanupCounts.set(root, (cleanupCounts.get(root) ?? 0) + 1);
        },
      });
    }
    const epoch = lifecycle.captureEpoch(root);
    lifecycle.updateRoot(root, targets, packageRoots, epoch);
    if (opts.failAfterCompose) {
      servedWorkspaces.add(workspaceId);
      failedPackages.set(`workspace:${workspaceId}`, ['pkg-a']);
      if (!opts.wasRemembered) {
        servedWorkspaces.delete(workspaceId);
        failedAdmissions.delete(workspaceId);
        failedPackages.delete(`workspace:${workspaceId}`);
        trackedForgetScope(`workspace:${workspaceId}`);
        workspaces.delete(workspaceId);
        if (![...workspaces.values()].includes(root)) lifecycle.releaseRoot(root);
      } else {
        servedWorkspaces.delete(workspaceId);
        failedAdmissions.set(workspaceId, root);
      }
      return;
    }
    servedWorkspaces.add(workspaceId);
    failedAdmissions.delete(workspaceId);
  };

  const remove = (workspaceId: string) => {
    const removedRoot = workspaces.get(workspaceId);
    workspaces.delete(workspaceId);
    servedWorkspaces.delete(workspaceId);
    failedAdmissions.delete(workspaceId);
    failedPackages.delete(`workspace:${workspaceId}`);
    trackedForgetScope(`workspace:${workspaceId}`);
    if (removedRoot !== undefined && ![...workspaces.values()].includes(removedRoot)) {
      lifecycle.releaseRoot(removedRoot);
    }
  };

  const close = () => {
    void watcher.close();
    void discoveryWatcher.close();
    for (const pkgWatcher of packageWatchers.values()) void pkgWatcher.close();
    packageWatchers.clear();
    packageNames.clear();
    lifecycle.clear();
  };

  return {
    lifecycle,
    bundler,
    admit,
    remove,
    close,
    workspaces,
    servedWorkspaces,
    failedAdmissions,
    failedPackages,
    declarationsByRoot,
    repositoryContexts,
    packageWatchers,
    packageNames,
    cleanupCounts,
    forgottenRoots,
    forgottenScopes,
  };
}

describe('Phase 1C workspace admission/removal acceptance', () => {
  it('returns all watchers, caches, and tracking maps to zero across 1,000 unique workspace cycles', async () => {
    const h = createHarness();
    try {
      for (let i = 0; i < 1_000; i += 1) {
        const id = `ws-${i}`;
        const root = `/tmp/workspaces/ws-${i}`;
        const pkg = `/tmp/packages/pkg-${i}`;
        h.admit(
          id,
          root,
          [{ path: path.join(root, 'skills'), recursive: true }, { path: path.join(root, '.po', 'mcp-config.yaml') }],
          [pkg],
        );
        h.remove(id);
      }
      await vi.advanceTimersByTimeAsync(200);
      expect(watched.size).toBe(0);
      expect(h.lifecycle.counts()).toEqual({
        rootWatches: 0,
        pendingDiscoveries: 0,
        localPackageRoots: 0,
        localPackageRootRefs: 0,
      });
      expect(h.packageWatchers.size).toBe(0);
      expect(h.packageNames.size).toBe(0);
      expect(h.declarationsByRoot.size).toBe(0);
      expect(h.repositoryContexts.size).toBe(0);
      expect(h.servedWorkspaces.size).toBe(0);
      expect(h.failedAdmissions.size).toBe(0);
      expect(h.failedPackages.size).toBe(0);
      expect(h.bundler.retainedGenerations()).toBe(0);
      expect(h.forgottenRoots).toHaveLength(1_000);
      expect(h.forgottenScopes).toHaveLength(1_000);
      expect(h.cleanupCounts.size).toBe(1_000);
    } finally {
      h.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('keeps shared roots and shared local package roots alive until last workspace releases', async () => {
    const h = createHarness();
    try {
      const sharedRoot = '/tmp/shared-root';
      const otherRoot = '/tmp/other-root';
      const sharedPkg = '/tmp/shared-pkg';
      h.admit('ws-a', sharedRoot, [{ path: path.join(sharedRoot, 'skills'), recursive: true }], [sharedPkg]);
      h.admit('ws-b', sharedRoot, [{ path: path.join(sharedRoot, 'skills'), recursive: true }], [sharedPkg]);
      h.admit('ws-c', otherRoot, [{ path: path.join(otherRoot, 'skills'), recursive: true }], [sharedPkg]);
      await vi.advanceTimersByTimeAsync(0);

      h.remove('ws-a');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.forgottenRoots).not.toContain(sharedRoot);
      expect(h.packageWatchers.has(sharedPkg)).toBe(true);
      expect(h.declarationsByRoot.has(sharedRoot)).toBe(true);
      expect(h.repositoryContexts.has(sharedRoot)).toBe(true);

      h.remove('ws-b');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.forgottenRoots).toContain(sharedRoot);
      expect(h.declarationsByRoot.has(sharedRoot)).toBe(false);
      expect(h.repositoryContexts.has(sharedRoot)).toBe(false);
      // Shared package root must stay watched while ws-c on otherRoot still holds it.
      expect(h.packageWatchers.has(sharedPkg)).toBe(true);

      h.remove('ws-c');
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.size).toBe(0);
      expect(h.lifecycle.counts()).toEqual({
        rootWatches: 0,
        pendingDiscoveries: 0,
        localPackageRoots: 0,
        localPackageRootRefs: 0,
      });
      expect(h.packageWatchers.size).toBe(0);
    } finally {
      h.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('deduplicates overlapping discovery targets within a single composition', async () => {
    const h = createHarness();
    try {
      const root = '/tmp/overlap-root';
      const dir = path.join(root, 'domains');
      h.admit('ws-overlap', root, [{ path: dir, recursive: true }, { path: path.join(dir, 'mcp-config.yaml') }], []);
      await vi.advanceTimersByTimeAsync(0);
      h.remove('ws-overlap');
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.size).toBe(0);
      expect(h.lifecycle.counts()).toEqual({
        rootWatches: 0,
        pendingDiscoveries: 0,
        localPackageRoots: 0,
        localPackageRootRefs: 0,
      });
    } finally {
      h.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('never releases the protected host config root when a workspace sharing it is removed', async () => {
    const hostRoot = '/tmp/po-host-home';
    const h = createHarness({ protectedRoot: hostRoot });
    try {
      h.admit('ws-host', hostRoot, [{ path: path.join(hostRoot, 'skills'), recursive: true }], []);
      await vi.advanceTimersByTimeAsync(0);
      h.remove('ws-host');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.forgottenRoots).not.toContain(hostRoot);
      expect(h.lifecycle.counts().rootWatches).toBe(1);
      expect(h.declarationsByRoot.has(hostRoot)).toBe(true);
      expect(h.repositoryContexts.has(hostRoot)).toBe(true);
    } finally {
      h.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('cleans up failed unremembered and remembered admissions and preserves shared roots on failure', async () => {
    const h = createHarness();
    try {
      const failRoot = '/tmp/fail-root';
      const failPkg = '/tmp/fail-pkg';
      h.admit('ws-fail-new', failRoot, [{ path: path.join(failRoot, 'skills'), recursive: true }], [failPkg], {
        failAfterCompose: true,
        wasRemembered: false,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.size).toBe(0);
      expect(h.servedWorkspaces.has('ws-fail-new')).toBe(false);
      expect(h.failedPackages.has('workspace:ws-fail-new')).toBe(false);
      expect(h.failedAdmissions.has('ws-fail-new')).toBe(false);
      expect(h.forgottenRoots).toContain(failRoot);
      expect(h.forgottenScopes).toContain('workspace:ws-fail-new');

      const rememberedRoot = '/tmp/remembered-root';
      h.admit('ws-fail-old', rememberedRoot, [{ path: path.join(rememberedRoot, 'skills'), recursive: true }], [], {
        failAfterCompose: true,
        wasRemembered: true,
      });
      expect(h.failedAdmissions.get('ws-fail-old')).toBe(rememberedRoot);
      h.remove('ws-fail-old');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.failedAdmissions.size).toBe(0);
      expect(watched.size).toBe(0);
      expect(h.forgottenRoots).toContain(rememberedRoot);

      const sharedRoot = '/tmp/shared-fail-root';
      h.admit('ws-live', sharedRoot, [{ path: path.join(sharedRoot, 'skills'), recursive: true }], []);
      h.admit('ws-fail-shared', sharedRoot, [{ path: path.join(sharedRoot, 'skills'), recursive: true }], [], {
        failAfterCompose: true,
        wasRemembered: false,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.declarationsByRoot.has(sharedRoot)).toBe(true);
      expect(h.lifecycle.counts().rootWatches).toBe(1);
    } finally {
      h.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('ignores stale async composition updates that complete after releaseRoot', async () => {
    const h = createHarness();
    try {
      const root = '/tmp/stale-root';
      const staleEpoch = h.lifecycle.captureEpoch(root);
      h.lifecycle.releaseRoot(root);
      const freshEpoch = h.lifecycle.captureEpoch(root);
      const applied = h.lifecycle.updateRoot(
        root,
        [{ path: path.join(root, 'skills'), recursive: true }],
        ['/tmp/stale-pkg'],
        staleEpoch,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(applied).toBe(false);
      expect(watched.size).toBe(0);
      expect(h.lifecycle.counts().pendingDiscoveries).toBe(1);
      expect(h.lifecycle.updateRoot(root, [], [], freshEpoch)).toBe(true);
      h.lifecycle.releaseRoot(root);
      expect(h.lifecycle.counts()).toEqual({
        rootWatches: 0,
        pendingDiscoveries: 0,
        localPackageRoots: 0,
        localPackageRootRefs: 0,
      });
    } finally {
      h.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });
});
