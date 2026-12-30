import {
  PO_WORKSPACE_CACHE_SERVICE as CONTRACT_SERVICE,
  type PoWorkspaceCache,
  type PoWorkspaceCacheConfig,
  type PoWorkspaceCacheEntry,
  type PoWorkspaceCacheErrorCode,
  type PoWorkspaceCacheFactory,
  type PoWorkspaceCacheKey,
  type PoWorkspaceCacheOptions,
  type PoWorkspaceCacheValue,
} from '@agimon-ai/po-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PO_BROWSER_CAPACITY_CONTRACT,
  PO_HOST_SERVICE_CONTRACTS,
  PO_WORKSPACE_CACHE_CONTRACT,
  PO_WORKSPACE_CACHE_SERVICE,
  PoServerScope,
} from '../../../src/exports/serverPlugin';
import type { PoServerScopeService, PoServiceBindingMetadata } from '../../../src/schemas/serverScope';
import { createHubCore } from '../../../src/server/headlessHubCore';
import type { HeadlessHubState } from '../../../src/server/headlessHubState';
import {
  checkAlias,
  checkProvider,
  isProtectedServiceName,
  packageScope,
  readable,
} from '../../../src/server/serverScopeAccess';
import {
  bindWorkspaceCache,
  workspaceCacheSettings,
  extractWorkspaceCacheConfigFromSnapshot,
} from '../../../src/server/workspaceCacheBinding';

afterEach(() => vi.restoreAllMocks());

function makeCacheHandle(packageName: string): PoWorkspaceCache {
  const store = new Map<string, PoWorkspaceCacheEntry>();
  const keyOf = (key: PoWorkspaceCacheKey) => `${packageName}:${key.namespace}:${key.version}:${key.fingerprint}`;
  return {
    abiVersion: 1,
    async get(key: PoWorkspaceCacheKey, _options?: PoWorkspaceCacheOptions) {
      const hit = store.get(keyOf(key));
      return hit ? { ...hit, bytes: hit.bytes.slice(), hit: true } : undefined;
    },
    async put(key: PoWorkspaceCacheKey, value: PoWorkspaceCacheValue, _options?: PoWorkspaceCacheOptions) {
      const entry: PoWorkspaceCacheEntry = {
        digest: key.fingerprint,
        bytes: value.bytes.slice(),
        contentType: value.contentType,
        byteLength: value.bytes.byteLength,
        ...(value.metadata !== undefined ? { metadata: value.metadata } : {}),
        hit: false,
      };
      if (value.cacheable !== false) store.set(keyOf(key), entry);
      return { ...entry, bytes: entry.bytes.slice() };
    },
    async getOrCompute(key, produce, options) {
      const existing = await this.get(key, options);
      if (existing) return existing;
      const computed = await produce(options?.signal ?? new AbortController().signal);
      return this.put(key, computed, options);
    },
    async invalidate(key: PoWorkspaceCacheKey) {
      store.delete(keyOf(key));
    },
  };
}

function makeFactory(onClose = vi.fn(async () => undefined)): PoWorkspaceCacheFactory & {
  calls: Array<{ packageName: string; context?: { level: string; sessionId?: string; workspaceId?: string } }>;
} {
  const calls: Array<{ packageName: string; context?: { level: string; sessionId?: string; workspaceId?: string } }> =
    [];
  const handles = new Map<string, PoWorkspaceCache>();
  return {
    calls,
    forCaller(packageName, _isActive, _own, context) {
      calls.push({ packageName, context });
      let handle = handles.get(packageName);
      if (!handle) {
        handle = makeCacheHandle(packageName);
        handles.set(packageName, handle);
      }
      return handle;
    },
    close: onClose,
  };
}

function makePolicyAwareFactory(
  onClose: () => Promise<void> = async () => undefined,
  config?: PoWorkspaceCacheConfig,
): PoWorkspaceCacheFactory {
  const handles = new Map<string, PoWorkspaceCache>();
  const disabled = config?.maxBytes === 0;
  return {
    forCaller(packageName) {
      let handle = handles.get(packageName);
      if (!handle) {
        handle = disabled
          ? {
              abiVersion: 1,
              async get() {
                return undefined;
              },
              async put(_key, value) {
                return {
                  digest: 'disabled',
                  bytes: new Uint8Array(value.bytes),
                  byteLength: value.bytes.byteLength,
                  contentType: value.contentType,
                  ...(value.metadata ? { metadata: value.metadata } : {}),
                  hit: false,
                };
              },
              async getOrCompute(_key, produce, options) {
                const value = await produce(options?.signal ?? new AbortController().signal);
                return {
                  digest: 'disabled',
                  bytes: new Uint8Array(value.bytes),
                  byteLength: value.bytes.byteLength,
                  contentType: value.contentType,
                  ...(value.metadata ? { metadata: value.metadata } : {}),
                  hit: false,
                };
              },
              async invalidate() {
                return undefined;
              },
            }
          : makeCacheHandle(packageName);
        handles.set(packageName, handle);
      }
      return handle;
    },
    close: onClose,
  };
}

function metadataForPackage(packageName: string): PoServiceBindingMetadata {
  return {
    owner: { kind: 'package', packageName, origin: 'unknown' },
    contracts: [],
  };
}

function mockScopeService(level: 'host' | 'workspace' | 'session', value: unknown): PoServerScopeService {
  return {
    level,
    owner: { kind: 'host', packageName: null, origin: 'unknown' },
    own: () => undefined,
    provide: async () => async () => undefined,
    resolve: (contract: { name: string }) => (contract.name === PO_WORKSPACE_CACHE_SERVICE ? value : undefined),
    follow: () => () => undefined,
  } as unknown as PoServerScopeService;
}

describe('PO_WORKSPACE_CACHE_CONTRACT', () => {
  it('exports aligned service id, contract metadata, and types', () => {
    const _cfg: PoWorkspaceCacheConfig = { maxBytes: 1024, maxObjectBytes: 512, idleTtlDays: 7 };
    const _err: PoWorkspaceCacheErrorCode = 'invalid_key';
    expect(_cfg.maxBytes).toBe(1024);
    expect(_err).toBe('invalid_key');
    expect(CONTRACT_SERVICE).toBe('po/workspace-cache');
    expect(PO_WORKSPACE_CACHE_SERVICE).toBe('po/workspace-cache');
    expect(PO_WORKSPACE_CACHE_CONTRACT.name).toBe('po/workspace-cache');
    expect(PO_WORKSPACE_CACHE_CONTRACT.scope).toBe('workspace');
    expect(PO_WORKSPACE_CACHE_CONTRACT.description).toBeTruthy();
    expect(PO_HOST_SERVICE_CONTRACTS).toContain(PO_WORKSPACE_CACHE_CONTRACT);
  });

  it('protects provider binding and scope readability', () => {
    expect(isProtectedServiceName(PO_WORKSPACE_CACHE_SERVICE)).toBe(true);

    // Host may bind at workspace scope.
    expect(() =>
      checkProvider(PO_WORKSPACE_CACHE_CONTRACT, {
        owner: { kind: 'host', packageName: null, origin: 'unknown' },
        contracts: [],
      }),
    ).not.toThrow();

    // Packages may never provide po/workspace-cache.
    expect(() => checkProvider(PO_WORKSPACE_CACHE_CONTRACT, metadataForPackage('@test/pkg-a'))).toThrow(
      /Unauthorized provider/i,
    );

    // Readable by packages in workspace and session scopes, never host or anonymous caller.
    expect(readable(PO_WORKSPACE_CACHE_CONTRACT, '@test/pkg-a', 'workspace', false, false)).toBe(true);
    expect(readable(PO_WORKSPACE_CACHE_CONTRACT, '@test/pkg-a', 'session', false, true)).toBe(true);
    expect(readable(PO_WORKSPACE_CACHE_CONTRACT, '@test/pkg-a', 'host', false, false)).toBe(false);
    expect(readable(PO_WORKSPACE_CACHE_CONTRACT, null, 'workspace', false, false)).toBe(false);
  });

  it('projects per-caller handles, isolates packages, guards expiration, and blocks aliasing', async () => {
    const factory = makeFactory();
    let active = true;
    const rev = { value: 0 };
    const own = vi.fn();
    const baseScope = mockScopeService('session', factory);

    const scopeA = packageScope(
      baseScope,
      metadataForPackage('@test/pkg-a'),
      () => active,
      () => rev.value,
      own,
      {
        sessionId: 's-1',
        workspaceId: 'w-1',
      },
    );
    const scopeB = packageScope(
      baseScope,
      metadataForPackage('@test/pkg-b'),
      () => active,
      () => rev.value,
      own,
      {
        sessionId: 's-1',
        workspaceId: 'w-1',
      },
    );

    const cacheA = scopeA.resolve(PO_WORKSPACE_CACHE_CONTRACT)!;
    const cacheB = scopeB.resolve(PO_WORKSPACE_CACHE_CONTRACT)!;
    expect(cacheA).toBeDefined();
    expect(cacheB).toBeDefined();
    expect('forCaller' in cacheA).toBe(false);
    expect('close' in cacheA).toBe(false);

    expect(factory.calls).toEqual([
      { packageName: '@test/pkg-a', context: { level: 'session', sessionId: 's-1', workspaceId: 'w-1' } },
      { packageName: '@test/pkg-b', context: { level: 'session', sessionId: 's-1', workspaceId: 'w-1' } },
    ]);

    const key: PoWorkspaceCacheKey = {
      namespace: 'thumbs',
      version: 1,
      fingerprint: 'a'.repeat(64),
    };
    await cacheA.put(key, { bytes: new Uint8Array([1, 2, 3]), contentType: 'image/webp' });
    expect((await cacheA.get(key))?.hit).toBe(true);
    expect(await cacheB.get(key)).toBeUndefined();

    // Aliasing / republishing projected handle or its methods must throw.
    const names = new WeakMap<object, string>();
    expect(() => checkAlias(names, 'other/service', cacheA)).toThrow(/Protected service alias/i);
    expect(() => checkAlias(names, 'other/method', cacheA.get)).toThrow(/Protected service alias/i);

    // Expiration immediately invalidates handles, including detached method references.
    const detachedGet = cacheA.get;
    active = false;
    expect(() => detachedGet(key)).toThrow(/Service access expired/i);
  });

  it('rejects malformed workspace cache projections that expose factory methods', () => {
    const badFactory = {
      forCaller: () => ({ abiVersion: 1, forCaller: () => ({}) }),
      close: async () => undefined,
    };
    const scope = packageScope(
      mockScopeService('workspace', badFactory),
      metadataForPackage('@test/pkg-a'),
      () => true,
      () => 0,
      vi.fn(),
    );
    expect(() => scope.resolve(PO_WORKSPACE_CACHE_CONTRACT)).toThrow(/Invalid workspace cache projection/i);
  });

  it('binds workspace cache in openWorkspaceScope, skips blank ids, and closes on dispose or bind failure', async () => {
    const close = vi.fn(async () => undefined);
    const factory = makeFactory(close);
    const openWorkspaceCache = vi.fn(async () => factory);

    const hub = {
      globalScope: undefined,
      workspaceScopes: new Map<string, Promise<PoServerScope>>(),
      workspacePresence: new Map(),
      options: { platform: { openWorkspaceCache } },
    } as unknown as HeadlessHubState;

    const globalScope = {
      own: vi.fn(),
      bind: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
    } as unknown as PoServerScope;

    const cleanups: Array<() => void | Promise<void>> = [];
    const bind = vi.fn(async () => undefined);
    const workspaceScope = {
      resolve: vi.fn(),
      own: vi.fn((fn: () => void | Promise<void>) => cleanups.push(fn)),
      bind,
      dispose: vi.fn(async () => {
        for (const fn of cleanups.splice(0).reverse()) await fn();
      }),
    } as unknown as PoServerScope;

    vi.spyOn(PoServerScope, 'open').mockResolvedValueOnce(globalScope).mockResolvedValueOnce(workspaceScope);

    const { openWorkspaceScope } = createHubCore(hub);
    await openWorkspaceScope('  ws-123  ');

    expect(openWorkspaceCache).toHaveBeenCalledTimes(1);
    expect(openWorkspaceCache).toHaveBeenCalledWith({ workspaceId: 'ws-123' });
    expect(globalScope.bind).toHaveBeenCalledExactlyOnceWith(PO_BROWSER_CAPACITY_CONTRACT, expect.anything());
    expect(bind).toHaveBeenCalledWith(
      PO_WORKSPACE_CACHE_CONTRACT,
      expect.objectContaining({ forCaller: expect.any(Function) }),
    );

    await workspaceScope.dispose();
    expect(close).toHaveBeenCalledTimes(1);

    // Blank workspace ID must not open a cache.
    openWorkspaceCache.mockClear();
    vi.spyOn(PoServerScope, 'open').mockResolvedValueOnce(workspaceScope);
    await openWorkspaceScope('   ');
    expect(openWorkspaceCache).not.toHaveBeenCalled();

    // Bind failure after opening must dispose workspace and close the opened cache factory.
    close.mockClear();
    openWorkspaceCache.mockClear();
    const failBindCleanups: Array<() => void | Promise<void>> = [];
    const failingWorkspace = {
      resolve: vi.fn(),
      own: vi.fn((fn: () => void | Promise<void>) => failBindCleanups.push(fn)),
      bind: vi.fn(async (contract: { name: string }) => {
        if (contract.name === PO_WORKSPACE_CACHE_SERVICE) throw new Error('bind boom');
      }),
      dispose: vi.fn(async () => {
        for (const fn of failBindCleanups.splice(0).reverse()) await fn();
      }),
    } as unknown as PoServerScope;
    vi.spyOn(PoServerScope, 'open').mockResolvedValueOnce(failingWorkspace);
    await expect(openWorkspaceScope('ws-fail')).rejects.toThrow('bind boom');
    expect(openWorkspaceCache).toHaveBeenCalledWith({ workspaceId: 'ws-fail' });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('publishes PO_WORKSPACE_CACHE_CONTRACT in brain services snapshot at workspace scope', async () => {
    const host = await PoServerScope.open('host');
    const workspace = await PoServerScope.open('workspace', host);
    try {
      const factory = makeFactory();
      await workspace.bind(PO_WORKSPACE_CACHE_CONTRACT, factory as unknown as PoWorkspaceCache);

      const snapshot = workspace.snapshot();
      const service = snapshot.services.find((entry) => entry.name === PO_WORKSPACE_CACHE_SERVICE);
      expect(service).toBeDefined();
      expect(service?.public).toBe(true);
      expect(service?.scope.level).toBe('workspace');
      expect(service?.owner.kind).toBe('host');
      expect(service?.description).toBe(PO_WORKSPACE_CACHE_CONTRACT.description);
    } finally {
      await host.dispose();
    }
  });

  it('extracts and validates allowlisted cache.workspace policy including maxBytes: 0', () => {
    expect(extractWorkspaceCacheConfigFromSnapshot(undefined)).toBeUndefined();
    expect(extractWorkspaceCacheConfigFromSnapshot({ settings: {} })).toBeUndefined();
    expect(extractWorkspaceCacheConfigFromSnapshot({ settings: { cache: { workspace: {} } } })).toBeUndefined();
    expect(
      extractWorkspaceCacheConfigFromSnapshot({
        settings: {
          cache: {
            workspace: {
              maxBytes: 0,
              maxObjectBytes: 4096,
              idleTtlDays: 7,
              path: '/should/not/pass',
            },
          },
        },
      }),
    ).toEqual({ maxBytes: 0, maxObjectBytes: 4096, idleTtlDays: 7 });
    expect(
      extractWorkspaceCacheConfigFromSnapshot({
        settings: {
          cache: {
            workspace: {
              maxBytes: 2048,
              maxObjectBytes: 8192,
              idleTtlDays: 365,
            },
          },
        },
      }),
    ).toEqual({ maxBytes: 2048, maxObjectBytes: 2048, idleTtlDays: 365 });
    expect(
      extractWorkspaceCacheConfigFromSnapshot({
        settings: {
          cache: {
            workspace: {
              maxBytes: -1,
              maxObjectBytes: 512,
              idleTtlDays: 0,
            },
          },
        },
      }),
    ).toBeUndefined();
  });

  it('passes pre-bound workspace policy to the opener', async () => {
    const close = vi.fn(async () => undefined);
    const openWorkspaceCache = vi.fn(async (input: { workspaceId: string; config?: PoWorkspaceCacheConfig }) =>
      makePolicyAwareFactory(close, input.config),
    );
    const host = await PoServerScope.open('host');
    try {
      const workspace = await PoServerScope.open('workspace', host);
      await workspace.bind(workspaceCacheSettings, {
        merged: async () => ({ cache: { workspace: { maxBytes: 0, idleTtlDays: 5 } } }),
      });
      await bindWorkspaceCache(workspace, openWorkspaceCache, 'ws-disabled');

      expect(openWorkspaceCache).toHaveBeenCalledTimes(1);
      expect(openWorkspaceCache).toHaveBeenCalledWith({
        workspaceId: 'ws-disabled',
        config: { maxBytes: 0, idleTtlDays: 5 },
      });
    } finally {
      await host.dispose();
    }
  });

  it('uses a late workspace policy for a child session and existing handles', async () => {
    const opened: Array<{
      input: { workspaceId: string; config?: PoWorkspaceCacheConfig };
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const openWorkspaceCache = vi.fn(async (input: { workspaceId: string; config?: PoWorkspaceCacheConfig }) => {
      const close = vi.fn(async () => undefined);
      opened.push({ input, close });
      return makePolicyAwareFactory(close, input.config);
    });

    const host = await PoServerScope.open('host');
    try {
      const hub = {
        globalScope: Promise.resolve(host),
        workspaceScopes: new Map<string, Promise<PoServerScope>>(),
        workspacePresence: new Map(),
        options: { platform: { openWorkspaceCache } },
      } as unknown as HeadlessHubState;

      const { openWorkspaceScope } = createHubCore(hub);
      const workspace = await openWorkspaceScope('ws-late-config');
      expect(openWorkspaceCache).toHaveBeenCalledTimes(1);
      expect(openWorkspaceCache).toHaveBeenLastCalledWith({ workspaceId: 'ws-late-config' });

      const callerScope = packageScope(
        (await PoServerScope.open('session', workspace)).service(),
        metadataForPackage('@test/pkg-a'),
        () => true,
        () => 0,
        () => undefined,
        { sessionId: 's-late-config', workspaceId: 'ws-late-config' },
      );
      const cache = callerScope.resolve(PO_WORKSPACE_CACHE_CONTRACT)!;
      const key: PoWorkspaceCacheKey = {
        namespace: 'style-system.bundle',
        version: 1,
        fingerprint: 'b'.repeat(64),
      };
      const value: PoWorkspaceCacheValue = {
        bytes: new Uint8Array([1, 2, 3]),
        contentType: 'application/octet-stream',
      };

      // Initially enabled: put persists and get hits.
      await cache.put(key, value);
      expect((await cache.get(key))?.hit).toBe(true);

      const unbind = await workspace.bind(workspaceCacheSettings, {
        merged: async () => ({ cache: { workspace: { maxBytes: 0 } } }),
      });

      // Immediate cache calls wait for the reopen with maxBytes: 0 and observe disabled persistence.
      await cache.put(key, value);
      expect(await cache.get(key)).toBeUndefined();
      expect(openWorkspaceCache).toHaveBeenCalledTimes(2);
      expect(openWorkspaceCache).toHaveBeenLastCalledWith({
        workspaceId: 'ws-late-config',
        config: { maxBytes: 0 },
      });
      expect(opened[0]!.close).toHaveBeenCalledTimes(1);

      await unbind();
      await workspace.bind(workspaceCacheSettings, {
        merged: async () => ({ cache: { workspace: { maxBytes: 8192, maxObjectBytes: 4096 } } }),
      });
      await cache.put(key, value);
      expect((await cache.get(key))?.hit).toBe(true);
      expect(openWorkspaceCache).toHaveBeenLastCalledWith({
        workspaceId: 'ws-late-config',
        config: { maxBytes: 8192, maxObjectBytes: 4096 },
      });
      expect(opened[1]!.close).toHaveBeenCalledTimes(1);

      await host.dispose();
      expect(opened[2]!.close).toHaveBeenCalledTimes(1);
    } finally {
      await host.dispose();
    }
  });
});
