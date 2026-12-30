import fs from 'node:fs';
import os from 'node:os';

import { type McpServerStateChange, MemoryTokenStore, type SharedServices } from '@agimon-ai/po-mcp-proxy';
import mcpProxyPackage from '@agimon-ai/po-mcp-proxy/package.json' with { type: 'json' };
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  definitionsCachePath,
  McpRuntimeOwner,
  readCachedCatalog,
  readCatalogWithDiagnostics,
} from '../src/services/mcpRuntime';
import type { McpConfigSource } from '../src/types/mcpConfig';
import { configFiles, hostRuntime, path, proxyHost } from './hostPath';

const createProxyContainer = vi.fn();
const tokenStore = new MemoryTokenStore();
const getDefaultCachePath = vi.fn((..._args: unknown[]) => '/cache/definitions.json');

function configSource(
  sourcePath: string,
  cacheKey = sourcePath,
  format: McpConfigSource['format'] = 'claude',
): McpConfigSource {
  return { path: sourcePath, format, cacheKey };
}

// Only the two entry points po-mcp calls are stubbed; every other export stays
// real so a barrel change surfaces as a type error rather than a silent undefined.
vi.mock('@agimon-ai/po-mcp-proxy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-mcp-proxy')>()),
  createProxyContainer: (...args: unknown[]) => createProxyContainer(...args),
}));

interface FakeContainer {
  services: SharedServices;
  dispose: ReturnType<typeof vi.fn>;
  emit: (change: McpServerStateChange) => void;
  unsubscribe: ReturnType<typeof vi.fn>;
}

function fakeContainer(): FakeContainer {
  const listeners = new Set<(change: McpServerStateChange) => void>();
  const dispose = vi.fn().mockResolvedValue(undefined);
  const unsubscribe = vi.fn();
  const services = {
    clientManager: {
      onServerStateChange: (listener: (change: McpServerStateChange) => void) => {
        listeners.add(listener);
        return unsubscribe;
      },
    },
    connectionsSettled: Promise.resolve(),
    dispose,
  } as unknown as SharedServices;

  return {
    services,
    dispose,
    unsubscribe,
    emit: (change) => {
      for (const listener of listeners) listener(change);
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  createProxyContainer.mockImplementation(() => Promise.resolve(fakeContainer().services));
});

describe('McpRuntimeOwner', () => {
  it('shares only equivalent concurrent starts and releases each generation once', async () => {
    const owner = new McpRuntimeOwner({ runExit: Effect.runPromiseExit });
    const options = { path, host: proxyHost, tokenStore, configSources: [configSource('/repo/test')] };
    const [a, b] = await Promise.all([owner.start(options), owner.start({ ...options })]);
    expect(a).toBeDefined();
    expect(a).toBe(b);
    expect(createProxyContainer).toHaveBeenCalledTimes(1);
    expect(createProxyContainer.mock.calls[0]?.[0]).toMatchObject({ backgroundConcurrency: 16 });
    const [old, current] = await Promise.all([
      owner.start(options),
      owner.start({ ...options, tokenStore: new MemoryTokenStore() }),
    ]);
    expect(old).toBeUndefined();
    expect(current).toBeDefined();
    await Promise.all([owner.dispose(), owner.dispose()]);
    expect(a?.services.dispose).toHaveBeenCalledTimes(1);
    expect(current?.services.dispose).toHaveBeenCalledTimes(1);
  });
  it('cleans up a late build when the host interrupts acquisition', async () => {
    const controller = new AbortController();
    const owner = new McpRuntimeOwner({
      runExit: (program) => Effect.runPromiseExit(program, { signal: controller.signal }),
    });
    const fake = fakeContainer();
    createProxyContainer.mockImplementationOnce(async () => {
      controller.abort();
      return fake.services;
    });
    expect(
      await owner.start({ path, host: proxyHost, tokenStore, configSources: [configSource('/repo/test')] }),
    ).toBeUndefined();
    expect(owner.getServices()).toBeUndefined();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });
  it('refuses to start without a token store, so the proxy never falls back to ~/.mcp-proxy', async () => {
    const owner = new McpRuntimeOwner();
    const options = { configSources: [configSource('/repo/.mcp.json')] } as unknown as Parameters<
      McpRuntimeOwner['start']
    >[0];

    await expect(owner.start(options)).rejects.toThrow('needs a token store');
    expect(createProxyContainer).not.toHaveBeenCalled();
  });

  it('never blocks startup on downstream connections', async () => {
    const owner = new McpRuntimeOwner();

    await owner.start({ path, host: proxyHost, tokenStore, configSources: [configSource('/repo/.mcp.json')] });

    expect(createProxyContainer).toHaveBeenCalledWith(expect.objectContaining({ startupMode: 'background' }));
  });

  it('uses admitted home instead of conflicting environment or machine home for the catalog', async () => {
    const owner = new McpRuntimeOwner();
    const configSources = [configSource('/repo/.mcp.json')];
    const homeDirectory = path.resolve('admitted-home');
    await owner.start({
      path,
      host: proxyHost,
      tokenStore,
      configSources,
      homeDirectory,
      environment: { HOME: '/other', USERPROFILE: '/other' },
    });
    expect(createProxyContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        definitionsCachePath: path.join(
          homeDirectory,
          '.mcp-proxy',
          path.basename(definitionsCachePath(configSources, path, homeDirectory)),
        ),
      }),
    );
  });

  it('binds each container to its session cwd and immutable environment', async () => {
    const owner = new McpRuntimeOwner();
    const environment = { WORKSPACE_MARKER: 'one' };
    await owner.start({
      path,
      host: proxyHost,
      tokenStore,
      configSources: [configSource('/worktree/.mcp.json')],
      workspaceRoot: '/worktree',
      executionCwd: '/worktree/nested',
      environment,
    });
    expect(createProxyContainer).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceRoot: '/worktree', executionCwd: '/worktree/nested', environment }),
    );
  });
  it('passes the ordered layers through as one config', async () => {
    const owner = new McpRuntimeOwner();
    const sources = [
      configSource('/repo/.mcp.json'),
      configSource('/plugin/.mcp.json', '/plugin/.mcp.json', 'internal'),
    ];

    await owner.start({ path, host: proxyHost, hostRuntime, tokenStore, configSources: sources });

    expect(createProxyContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        configSources: [
          { path: '/repo/.mcp.json', format: 'claude' },
          { path: '/plugin/.mcp.json', format: 'internal' },
        ],
        definitionsCachePath: definitionsCachePath(sources, path, hostRuntime.homeDirectory),
      }),
    );
  });

  it('does not build a container when no layer contributes servers', async () => {
    const owner = new McpRuntimeOwner();

    const handle = await owner.start({ path, tokenStore, configSources: [] });

    expect(handle).toBeUndefined();
    expect(createProxyContainer).not.toHaveBeenCalled();
  });

  it('starts without file sources only for an explicit session-server add, without a cache path', async () => {
    const owner = new McpRuntimeOwner();
    await expect(
      owner.start({ path, host: proxyHost, tokenStore, configSources: [], allowEmpty: true }),
    ).resolves.toBeDefined();
    expect(createProxyContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        configSources: [],
        definitionsCachePath: undefined,
      }),
    );
    await owner.dispose();
  });
  it('hands the host token store and authorization handler to the proxy', async () => {
    const owner = new McpRuntimeOwner();
    const tokenStore = { read: vi.fn(), write: vi.fn(), clear: vi.fn() };
    const onAuthorizationUrl = vi.fn();

    await owner.start({
      path,
      host: proxyHost,
      configSources: [configSource('/repo/.mcp.json')],
      tokenStore,
      onAuthorizationUrl,
    });

    expect(createProxyContainer).toHaveBeenCalledWith(
      expect.objectContaining({ auth: { tokenStore, onAuthorizationUrl } }),
    );
  });

  describe('server state stream', () => {
    it('forwards state changes to the host', async () => {
      const container = fakeContainer();
      createProxyContainer.mockResolvedValue(container.services);
      const onServerStateChange = vi.fn();
      const owner = new McpRuntimeOwner();

      await owner.start({
        path,
        host: proxyHost,
        tokenStore,
        configSources: [configSource('/repo/.mcp.json')],
        onServerStateChange,
      });
      container.emit({ serverName: 'pencil', state: 'connected' });

      expect(onServerStateChange).toHaveBeenCalledWith({ serverName: 'pencil', state: 'connected' });
    });

    it('releases the subscription on dispose', async () => {
      const container = fakeContainer();
      createProxyContainer.mockResolvedValue(container.services);
      const owner = new McpRuntimeOwner();
      await owner.start({
        path,
        host: proxyHost,
        tokenStore,
        configSources: [configSource('/repo/.mcp.json')],
        onServerStateChange: vi.fn(),
      });

      await owner.dispose();

      expect(container.unsubscribe).toHaveBeenCalled();
      expect(container.dispose).toHaveBeenCalled();
    });
  });

  describe('generation guard', () => {
    it('retires the previous container before building its replacement', async () => {
      const first = fakeContainer();
      const second = fakeContainer();
      createProxyContainer.mockResolvedValueOnce(first.services).mockResolvedValueOnce(second.services);
      const owner = new McpRuntimeOwner();

      await owner.start({ path, host: proxyHost, tokenStore, configSources: [configSource('/repo/.mcp.json')] });
      await owner.start({ path, host: proxyHost, tokenStore, configSources: [configSource('/repo/.mcp.json')] });

      expect(first.dispose).toHaveBeenCalledTimes(1);
      expect(second.dispose).not.toHaveBeenCalled();
    });

    // A `/domains` switch restarts the runtime while the previous connect is still in
    // flight. Its container must be thrown away rather than folded into the live session.
    it('discards a container whose generation was superseded while it was building', async () => {
      const stale = fakeContainer();
      const owner = new McpRuntimeOwner();
      let releaseStale: (() => void) | undefined;
      createProxyContainer.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseStale = () => resolve(stale.services);
          }),
      );
      const fresh = fakeContainer();
      createProxyContainer.mockImplementationOnce(() => Promise.resolve(fresh.services));

      const pending = owner.start({
        path,
        host: proxyHost,
        tokenStore,
        configSources: [configSource('/repo/.mcp.json')],
      });
      // Runtime loading is deliberately deferred now, so wait until the stale
      // build has actually claimed the first mocked container implementation.
      await vi.waitFor(() => expect(releaseStale).toBeTypeOf('function'));
      await owner.start({ path, host: proxyHost, tokenStore, configSources: [configSource('/repo/other.json')] });
      releaseStale?.();

      expect(await pending).toBeUndefined();
      expect(stale.dispose).toHaveBeenCalled();
    });

    it('does not forward state changes from a superseded container', async () => {
      const stale = fakeContainer();
      createProxyContainer.mockResolvedValue(stale.services);
      const onServerStateChange = vi.fn();
      const owner = new McpRuntimeOwner();
      await owner.start({
        path,
        host: proxyHost,
        tokenStore,
        configSources: [configSource('/repo/.mcp.json')],
        onServerStateChange,
      });

      await owner.start({ path, host: proxyHost, tokenStore, configSources: [configSource('/repo/other.json')] });
      stale.emit({ serverName: 'pencil', state: 'connected' });

      expect(onServerStateChange).not.toHaveBeenCalled();
    });

    it('invalidates every generation still in flight when disposed', async () => {
      const owner = new McpRuntimeOwner();
      const before = owner.currentGeneration;

      await owner.dispose();

      expect(owner.currentGeneration).toBeGreaterThan(before);
    });

    it('reports failed teardown and keeps the owner usable for a retry', async () => {
      const failing = fakeContainer();
      failing.dispose.mockRejectedValue(new Error('teardown exploded'));
      const replacement = fakeContainer();
      createProxyContainer.mockResolvedValueOnce(failing.services).mockResolvedValueOnce(replacement.services);
      const owner = new McpRuntimeOwner();
      await owner.start({ path, host: proxyHost, tokenStore, configSources: [configSource('/repo/.mcp.json')] });

      await expect(
        owner.start({ path, host: proxyHost, tokenStore, configSources: [configSource('/repo/.mcp.json')] }),
      ).rejects.toThrow('teardown exploded');
      expect(owner.getServices()).toBeUndefined();
      await expect(
        owner.start({ path, host: proxyHost, tokenStore, configSources: [configSource('/repo/.mcp.json')] }),
      ).resolves.toBeDefined();
    });
  });
});

describe('readCachedCatalog', () => {
  let cacheDirectory: string;
  let cachePath: string;

  beforeEach(() => {
    cacheDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-cache-'));
    cachePath = path.join(cacheDirectory, 'definitions.json');
    getDefaultCachePath.mockReturnValue(cachePath);
  });

  afterEach(() => {
    fs.rmSync(cacheDirectory, { recursive: true, force: true });
  });

  function writeCache(contents: unknown): void {
    fs.writeFileSync(
      cachePath,
      typeof contents === 'string'
        ? contents
        : JSON.stringify({ oneMcpVersion: mcpProxyPackage.version, ...(contents as Record<string, unknown>) }),
    );
  }

  it('shares concurrent catalog reads without retaining failed reads', async () => {
    writeCache({ servers: {} });
    const reader = vi.spyOn(configFiles, 'readFile');
    try {
      const read = () => readCachedCatalog([configSource('/repo/test')], getDefaultCachePath, configFiles);
      reader.mockRejectedValueOnce(new Error('transient'));
      await read();
      const catalogs = await Promise.all(Array.from({ length: 16 }, read));
      expect(new Set(catalogs).size).toBe(1);
      expect(reader).toHaveBeenCalledTimes(2);
    } finally {
      reader.mockRestore();
    }
  });
  it('exposes the previous run tools without connecting to anything', async () => {
    writeCache({ servers: { pencil: { serverName: 'pencil', tools: [{ name: 'get_screenshot', inputSchema: {} }] } } });

    const catalog = await readCachedCatalog([configSource('/repo/.mcp.json')], getDefaultCachePath, configFiles);

    expect(catalog.servers).toEqual([{ name: 'pencil', tools: [{ name: 'get_screenshot', inputSchema: {} }] }]);
    expect(createProxyContainer).not.toHaveBeenCalled();
  });

  it('keys the cache on the whole ordered layer list', async () => {
    writeCache({ servers: {} });

    const sources = [configSource('/repo/.mcp.json'), configSource('/plugin/.mcp.json')];
    await readCachedCatalog(sources, getDefaultCachePath, configFiles);

    expect(getDefaultCachePath).toHaveBeenCalledWith(sources);
  });

  it('changes cache identity when the content key changes at the same native path', async () => {
    const original = configSource('/repo/.mcp.json', 'native:repository:old-digest');
    const changed = configSource('/repo/.mcp.json', 'native:repository:new-digest');
    writeCache({
      servers: {
        pencil: {
          serverName: 'pencil',
          tools: [{ name: 'draw', inputSchema: { properties: { oldShape: { type: 'string' } } } }],
        },
      },
    });
    const originalCacheIdentity = definitionsCachePath([original], path, hostRuntime.homeDirectory);
    const cachePathFor = (sources: readonly McpConfigSource[]) =>
      definitionsCachePath(sources, path, hostRuntime.homeDirectory) === originalCacheIdentity
        ? cachePath
        : path.join(cacheDirectory, 'new-content-has-no-cache.json');

    expect(definitionsCachePath([changed], path, hostRuntime.homeDirectory)).not.toBe(
      definitionsCachePath([original], path, hostRuntime.homeDirectory),
    );
    expect(await readCachedCatalog([changed], cachePathFor, configFiles)).toEqual({ servers: [] });
  });

  it('treats a first run with no cache as an empty catalog', async () => {
    expect(await readCachedCatalog([configSource('/repo/.mcp.json')], getDefaultCachePath, configFiles)).toEqual({
      servers: [],
    });
  });

  it('survives a cache file that is not valid JSON', async () => {
    writeCache('not json');
    const diagnostics: string[] = [];
    await readCatalogWithDiagnostics([configSource('/repo/.mcp.json')], getDefaultCachePath, diagnostics, configFiles);
    expect(diagnostics).toEqual(['MCP catalog unavailable (invalid JSON). Starting without cached tools.']);

    expect(await readCachedCatalog([configSource('/repo/.mcp.json')], getDefaultCachePath, configFiles)).toEqual({
      servers: [],
    });
  });

  it('survives a cache file with no servers block', async () => {
    writeCache({ version: 1 });

    expect(await readCachedCatalog([configSource('/repo/.mcp.json')], getDefaultCachePath, configFiles)).toEqual({
      servers: [],
    });
  });

  it('rejects a definitions cache produced by another mcp-proxy version', async () => {
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        oneMcpVersion: '0.0.0-stale',
        servers: { pencil: { serverName: 'pencil', tools: [{ name: 'stale_schema' }] } },
      }),
    );

    expect(await readCachedCatalog([configSource('/repo/.mcp.json')], getDefaultCachePath, configFiles)).toEqual({
      servers: [],
    });
  });

  it('reads nothing when there are no config layers', async () => {
    expect(await readCachedCatalog([], getDefaultCachePath, configFiles)).toEqual({ servers: [] });
    expect(getDefaultCachePath).not.toHaveBeenCalled();
  });

  it('reuses frozen parsed catalog across calls with unchanged stat and refreshes on file change', async () => {
    const source = configSource('/repo/.mcp.json');
    writeCache({
      servers: {
        pencil: {
          serverName: 'pencil',
          tools: [{ name: 'draw', inputSchema: { properties: { shape: { type: 'string' } } } }],
        },
      },
    });

    const first = await readCachedCatalog([source], getDefaultCachePath, configFiles);
    const second = await readCachedCatalog([source], getDefaultCachePath, configFiles);
    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.servers)).toBe(true);

    writeCache({
      servers: {
        pencil: {
          serverName: 'pencil',
          tools: [
            { name: 'draw', inputSchema: { properties: { shape: { type: 'string' } } } },
            { name: 'erase', inputSchema: {} },
          ],
        },
      },
    });
    const refreshed = await readCachedCatalog([source], getDefaultCachePath, configFiles);
    expect(refreshed).not.toBe(first);
    expect(refreshed.servers[0]?.tools).toHaveLength(2);
  });

  it('bounds the in-process parsed catalog cache to 64 entries', async () => {
    const source = configSource('/repo/.mcp.json');
    for (let index = 0; index < 66; index++) {
      const entryPath = path.join(cacheDirectory, `cache-${index}.json`);
      fs.writeFileSync(
        entryPath,
        JSON.stringify({
          oneMcpVersion: mcpProxyPackage.version,
          servers: { s: { serverName: `s-${index}`, tools: [] } },
        }),
      );
      const catalog = await readCachedCatalog([source], () => entryPath, configFiles);
      expect(catalog.servers[0]?.name).toBe(`s-${index}`);
    }
  });
});
