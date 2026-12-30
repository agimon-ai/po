import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type BundlerService, createBundlerService } from '../../src/builders/server/bundlerService';
import { createWorkspaceRootLifecycle, type RootWatchTarget } from '../../src/builders/server/runtime';
import { createWatcherService, type WatchChangeSource } from '../../src/builders/server/watcherService';

type CommitScopeArgs = Parameters<BundlerService['commitScope']>;
type CommitApiScope = CommitScopeArgs[2];
type CommitBundle = CommitScopeArgs[3];
type CommitServerScope = CommitScopeArgs[4];
type CommitEntry = CommitBundle['entries'][number];

import { fakeDirectoryWatch } from '../helpers/directoryWatch';

const { watched, watch } = fakeDirectoryWatch();

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  watched.clear();
});

function createFakeScope(packageName: string, entry: CommitEntry) {
  let coordinator:
    | { onScopeMutation: (event: { outcomes: readonly { packageName: string }[] }) => Promise<void> }
    | undefined;
  const scope = {
    setPublicationCoordinator: (next: typeof coordinator) => {
      coordinator = next;
    },
    outcomes: (names: readonly string[]) =>
      names
        .filter((name) => name === packageName)
        .map((name) => ({
          packageName: name,
          status: 'pending_initial' as const,
          generation: null,
          effectiveBuildIdentity: null,
          effectiveSnapshotRoot: null,
          pendingDesired: { candidate: entry, missingContracts: ['host'] },
        })),
  } as unknown as CommitServerScope;
  return {
    scope,
    notifyMutation: async () => {
      await coordinator?.onScopeMutation({ outcomes: [{ packageName }] });
    },
  };
}

function makeBundle(packageName: string, index: number) {
  const entry: CommitEntry = {
    packageName,
    url: `file:///tmp/po-churn/${packageName}-${index}.mjs`,
    contentRevision: `rev-${index}`,
    entry: `entry-${index}`,
    module: `/tmp/po-churn/${packageName}-${index}.mjs`,
    scopes: ['workspace'],
    owners: [{ preset: 'copilot', layer: 'default' }],
    required: false,
  };
  const bundle = {
    entries: [entry],
    packages: [],
  } as unknown as CommitBundle;
  return { entry, bundle };
}

function createChurnHarness(
  options: { protectedRoot?: string; exists?: (directory: string) => Promise<boolean> } = {},
) {
  const isConfig = (file: string) => /\.ya?ml$/u.test(file);
  const exists = options.exists ?? (async () => true);
  const changes: WatchChangeSource[] = [];
  const notices: string[] = [];
  const watcher = createWatcherService({
    watch,
    onChange: (source) => changes.push(source),
    onNotice: (message) => notices.push(message),
    exists,
    settleMs: 25,
    revalidateMs: 50,
  });
  const discoveryWatcher = createWatcherService({
    watch,
    onChange: (source) => changes.push(source),
    onNotice: (message) => notices.push(message),
    exists,
    settleMs: 25,
    revalidateMs: 50,
  });
  const packageWatchers = new Map<string, ReturnType<typeof createWatcherService>>();
  const declarationsByRoot = new Map<string, Set<string>>();
  const repositoryContexts = new Map<string, { cleanup(): Promise<void> }>();
  const cleanupCounts = new Map<string, number>();
  const forgottenRoots: string[] = [];
  const forgottenScopes: string[] = [];
  const workspaces = new Map<string, string>();
  const servedWorkspaces = new Set<string>();
  const failedPackages = new Map<string, string[]>();
  const publishCalls: string[] = [];

  const bundler = createBundlerService({
    environment: {},
    homeDirectory: '/tmp/po-home',
    readOnly: true,
  });

  const trackedForgetRoot = (root: string) => {
    forgottenRoots.push(root);
    bundler.forgetRoot(root);
  };
  const trackedForgetScope = (key: string) => {
    forgottenScopes.push(key);
    bundler.forgetScope(key);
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
        onChange: (source) => changes.push(source),
        onNotice: (message) => notices.push(message),
        exists,
        settleMs: 25,
        revalidateMs: 50,
      });
      pkgWatcher.add({ path: pkgRoot, recursive: true });
      packageWatchers.set(pkgRoot, pkgWatcher);
    },
    onReleasePackageRoot: (pkgRoot) => {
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
    opts: { index?: number; observeBundler?: boolean; failAfterCompose?: boolean } = {},
  ) => {
    const scopeKey = `workspace:${workspaceId}`;
    const index = opts.index ?? 0;
    workspaces.set(workspaceId, root);
    const decls = declarationsByRoot.get(root) ?? new Set<string>();
    decls.add(workspaceId);
    declarationsByRoot.set(root, decls);
    if (!repositoryContexts.has(root)) {
      repositoryContexts.set(root, {
        cleanup: async () => {
          cleanupCounts.set(root, (cleanupCounts.get(root) ?? 0) + 1);
        },
      });
    }
    const epoch = lifecycle.captureEpoch(root);
    lifecycle.updateRoot(root, targets, packageRoots, epoch);

    let fakeScope: ReturnType<typeof createFakeScope> | undefined;
    if (opts.observeBundler) {
      const pkgName = `churn-pkg-${index % 8}`;
      const { entry, bundle } = makeBundle(pkgName, index);
      fakeScope = createFakeScope(pkgName, entry);
      bundler.observeScope(scopeKey, fakeScope.scope, (superseded) => {
        publishCalls.push(...superseded);
      });
      bundler.commitScope(scopeKey, root, 'workspace' as CommitApiScope, bundle, fakeScope.scope);
    }

    if (opts.failAfterCompose) {
      failedPackages.set(scopeKey, ['pkg-fail']);
      remove(workspaceId);
      return undefined;
    }

    servedWorkspaces.add(workspaceId);
    return fakeScope;
  };

  const remove = (workspaceId: string) => {
    const removedRoot = workspaces.get(workspaceId);
    const scopeKey = `workspace:${workspaceId}`;
    workspaces.delete(workspaceId);
    servedWorkspaces.delete(workspaceId);
    failedPackages.delete(scopeKey);
    trackedForgetScope(scopeKey);
    if (removedRoot !== undefined) {
      const decls = declarationsByRoot.get(removedRoot);
      decls?.delete(workspaceId);
      if (decls === undefined || decls.size === 0) {
        lifecycle.releaseRoot(removedRoot);
      }
    }
  };

  const close = () => {
    void watcher.close();
    void discoveryWatcher.close();
    for (const pkgWatcher of packageWatchers.values()) void pkgWatcher.close();
    packageWatchers.clear();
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
    failedPackages,
    declarationsByRoot,
    repositoryContexts,
    packageWatchers,
    cleanupCounts,
    forgottenRoots,
    forgottenScopes,
    changes,
    notices,
    publishCalls,
  };
}

describe('Phase 8 independent workspace churn acceptance', () => {
  it('converges watchers, retained generations, and observed scopes to the protected baseline across 1,000 overlapping churn cycles', async () => {
    const hostRoot = '/tmp/po-host-baseline';
    const hostPkg = '/tmp/po-host-pkg';
    const h = createChurnHarness({ protectedRoot: hostRoot });
    try {
      h.admit('ws-host', hostRoot, [{ path: path.join(hostRoot, 'skills'), recursive: true }], [hostPkg]);
      await vi.advanceTimersByTimeAsync(0);
      const baselineWatched = watched.size;
      expect(baselineWatched).toBe(3);

      const windowSize = 16;
      const activeIds: string[] = [];
      const removedScopeNotifiers: Array<() => Promise<void>> = [];
      let peakWatched = 0;
      let peakRetained = 0;
      let peakObserved = 0;

      for (let i = 0; i < 1_000; i += 1) {
        const id = `churn-${i}`;
        // Mix unique roots and shared roots across pairs while sharing a rotating pool of local package roots.
        const root = i % 5 === 0 ? `/tmp/churn-shared/group-${Math.floor(i / 2)}` : `/tmp/churn-unique/ws-${i}`;
        const sharedPkg = `/tmp/churn-pkgs/pkg-${i % 12}`;
        const fakeScope = h.admit(
          id,
          root,
          [{ path: path.join(root, 'skills'), recursive: true }, { path: path.join(root, '.po', 'mcp-config.yaml') }],
          [sharedPkg],
          { index: i, observeBundler: true },
        );
        if (fakeScope && i < 20) removedScopeNotifiers.push(fakeScope.notifyMutation);
        activeIds.push(id);

        if (activeIds.length > windowSize) {
          const evicted = activeIds.shift();
          if (evicted !== undefined) h.remove(evicted);
        }

        if (i % 50 === 0) {
          await vi.advanceTimersByTimeAsync(0);
          peakWatched = Math.max(peakWatched, watched.size);
          peakRetained = Math.max(peakRetained, h.bundler.retainedGenerations());
          peakObserved = Math.max(peakObserved, h.bundler.observedScopes().length);
        }
      }

      while (activeIds.length > 0) {
        const evicted = activeIds.shift();
        if (evicted !== undefined) h.remove(evicted);
      }

      await vi.advanceTimersByTimeAsync(200);

      // Verify the test exercised genuine concurrent churn before convergence.
      expect(peakWatched).toBeGreaterThan(baselineWatched);
      expect(peakRetained).toBeGreaterThan(0);
      expect(peakObserved).toBeGreaterThan(0);

      // Late notifications from evicted scopes must not publish after forgetScope.
      for (const notify of removedScopeNotifiers) await notify();
      expect(h.publishCalls).toHaveLength(0);

      // Verify exact convergence back to the protected host baseline.
      expect(watched.size).toBe(baselineWatched);
      expect(h.lifecycle.counts()).toEqual({
        rootWatches: 1,
        pendingDiscoveries: 0,
        localPackageRoots: 1,
        localPackageRootRefs: 1,
      });
      expect(h.packageWatchers.size).toBe(1);
      expect(h.packageWatchers.has(hostPkg)).toBe(true);
      expect(h.declarationsByRoot.size).toBe(1);
      expect(h.declarationsByRoot.has(hostRoot)).toBe(true);
      expect(h.repositoryContexts.size).toBe(1);
      expect(h.repositoryContexts.has(hostRoot)).toBe(true);
      expect(h.servedWorkspaces.size).toBe(1);
      expect(h.failedPackages.size).toBe(0);
      expect(h.bundler.retainedGenerations()).toBe(0);
      expect(h.bundler.observedScopes()).toEqual([]);
      expect(h.forgottenRoots).not.toContain(hostRoot);
      expect(h.forgottenScopes).toHaveLength(1_000);
      expect(h.cleanupCounts.has(hostRoot)).toBe(false);
      expect(h.notices).toEqual([]);
    } finally {
      h.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('converges across 1,000 cycles with missing-then-appearing directories, failed admissions, and stale discovery epochs', async () => {
    const existingDirs = new Set<string>();
    const h = createChurnHarness({
      exists: async (directory) => existingDirs.has(directory),
    });
    try {
      let staleRejected = 0;

      for (let i = 0; i < 1_000; i += 1) {
        const id = `fault-${i}`;
        const root = `/tmp/fault-ws/ws-${i}`;
        const skills = path.join(root, 'skills');
        const configDir = path.join(root, '.po');
        const pkg = `/tmp/fault-pkgs/pkg-${i % 10}`;

        if (i % 4 === 0) {
          // Directory exists at admit time.
          existingDirs.add(skills);
          existingDirs.add(configDir);
          existingDirs.add(pkg);
          h.admit(id, root, [{ path: skills, recursive: true }], [pkg], { index: i, observeBundler: true });
          h.remove(id);
        } else if (i % 4 === 1) {
          // Missing at admit time, removed before revalidation tick, then appears later.
          h.admit(id, root, [{ path: skills, recursive: true }], [pkg], { index: i, observeBundler: true });
          h.remove(id);
          existingDirs.add(skills);
          existingDirs.add(configDir);
          existingDirs.add(pkg);
        } else if (i % 4 === 2) {
          // Failed unremembered admission must roll back watches and bundler scope state.
          existingDirs.add(skills);
          existingDirs.add(configDir);
          h.admit(id, root, [{ path: skills, recursive: true }], [pkg], {
            index: i,
            observeBundler: true,
            failAfterCompose: true,
          });
        } else {
          // Stale async composition completes after releaseRoot and must be rejected.
          const staleEpoch = h.lifecycle.captureEpoch(root);
          h.lifecycle.releaseRoot(root);
          const freshEpoch = h.lifecycle.captureEpoch(root);
          const applied = h.lifecycle.updateRoot(root, [{ path: skills, recursive: true }], [pkg], staleEpoch);
          if (!applied) staleRejected += 1;
          expect(h.lifecycle.updateRoot(root, [], [], freshEpoch)).toBe(true);
          h.lifecycle.releaseRoot(root);
        }
      }

      // Advance past multiple revalidation and settle ticks.
      await vi.advanceTimersByTimeAsync(250);
      h.changes.length = 0;

      // Any late filesystem event should not trigger notifications because zero watchers remain.
      for (const emit of watched.values()) emit('late.yaml');
      await vi.advanceTimersByTimeAsync(100);

      expect(staleRejected).toBe(250);
      expect(watched.size).toBe(0);
      expect(h.lifecycle.counts()).toEqual({
        rootWatches: 0,
        pendingDiscoveries: 0,
        localPackageRoots: 0,
        localPackageRootRefs: 0,
      });
      expect(h.packageWatchers.size).toBe(0);
      expect(h.declarationsByRoot.size).toBe(0);
      expect(h.repositoryContexts.size).toBe(0);
      expect(h.servedWorkspaces.size).toBe(0);
      expect(h.failedPackages.size).toBe(0);
      expect(h.bundler.retainedGenerations()).toBe(0);
      expect(h.bundler.observedScopes()).toEqual([]);
      expect(h.changes).toEqual([]);
      expect(h.notices).toEqual([]);
    } finally {
      h.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('preserves exact ref-count convergence across 1,000 admit/remove waves on a single shared root and package root', async () => {
    const h = createChurnHarness();
    try {
      const sharedRoot = '/tmp/single-shared-root';
      const sharedPkg = '/tmp/single-shared-pkg';
      let index = 0;

      for (let wave = 0; wave < 250; wave += 1) {
        const ids: string[] = [];
        for (let member = 0; member < 4; member += 1) {
          const id = `shared-${index}`;
          h.admit(
            id,
            sharedRoot,
            [
              { path: path.join(sharedRoot, 'skills'), recursive: true },
              { path: path.join(sharedRoot, 'skills'), recursive: true },
            ],
            [sharedPkg, sharedPkg],
            { index, observeBundler: true },
          );
          ids.push(id);
          index += 1;
        }
        await vi.advanceTimersByTimeAsync(0);
        // Only one package watcher and one root watch entry despite 4 workspaces and duplicate targets.
        expect(h.packageWatchers.size).toBe(1);
        expect(h.lifecycle.counts().rootWatches).toBe(1);
        expect(h.lifecycle.counts().localPackageRoots).toBe(1);
        expect(h.lifecycle.counts().localPackageRootRefs).toBe(1);

        // Removing the first 3 workspaces must keep the shared root and package watcher alive.
        for (let member = 0; member < 3; member += 1) {
          h.remove(ids[member]!);
          expect(h.packageWatchers.size).toBe(1);
          expect(h.lifecycle.counts().rootWatches).toBe(1);
        }

        // Removing the final workspace drops everything back to zero.
        h.remove(ids[3]!);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.packageWatchers.size).toBe(0);
        expect(h.lifecycle.counts().rootWatches).toBe(0);
        expect(h.bundler.retainedGenerations()).toBe(0);
        expect(h.bundler.observedScopes()).toEqual([]);
      }

      await vi.advanceTimersByTimeAsync(100);
      expect(watched.size).toBe(0);
      expect(h.forgottenScopes).toHaveLength(1_000);
      expect(h.forgottenRoots).toHaveLength(250);
      expect(h.lifecycle.counts()).toEqual({
        rootWatches: 0,
        pendingDiscoveries: 0,
        localPackageRoots: 0,
        localPackageRootRefs: 0,
      });
      expect(h.declarationsByRoot.size).toBe(0);
      expect(h.repositoryContexts.size).toBe(0);
      expect(h.notices).toEqual([]);
    } finally {
      h.close();
      await vi.advanceTimersByTimeAsync(0);
    }
  });
});
