import { loadServerPackages } from '@agimon-ai/po-core/serverPlugin';
async function admitted(level: 'host' | 'workspace' | 'session') {
  const name = serverPlugin.name;
  const entry = {
    packageName: name,
    module: name,
    url: name,
    entry: 'server',
    required: true,
    scopes: [level],
    owners: [{ preset: 'code', layer: 'default' }],
  };
  return (
    await loadServerPackages(level, {
      entries: [entry],
      trustedStorageSources: new Map([[name, entry]]),
      preset: 'code',
      activeLayers: [],
      importer: async () => ({ default: serverPlugin }),
    })
  ).packages;
}
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ARTIFACTS_CONTRACT } from '@agimon-ai/po-artifact';
import { createHostConfigService, PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoApiScope } from '@agimon-ai/po-core/packageApi';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { createPoPluginRegistry } from '@agimon-ai/po-core/pluginProtocol';
import {
  createHostServicesRegistry,
  createPoServerHost,
  PO_HOST_SERVICES_CONTRACT,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_CONTRACT } from '@agimon-ai/po-db';
import { serverPlugin as poDbPlugin } from '@agimon-ai/po-db/extensions/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { SUBAGENT_ROOT_SESSION_ENV } from '@agimon-ai/po-session/childProcess';
import { Logger, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import contributions, { models } from '../../../generated/migrations';
import { serverPlugin } from '../../../generated/server';
import { IOS_POOL_DEFAULTS } from '../../../src/constants/ios';
import { IOS_POOL_CONTRACT, IOS_SETTINGS_CONTRACT } from '../../../src/schemas/contracts';
import type { IosPool } from '../../../src/services/devicePool/type';
import type { IosActivityRuntime } from '../../../src/services/iosActivity/type';
import { iosActivityReaderEvent } from '../../../src/types/iosUi';

// Never reach a real xcrun or ps from a test: every command answers as an empty device set would.
const commands = vi.hoisted(() => [] as string[][]);
vi.mock('../../../src/services/simctl', async (original) => ({
  ...(await original<typeof import('../../../src/services/simctl')>()),
  createShellRunner: () => async (argv: readonly string[]) => {
    commands.push([...argv]);
    if (argv.includes('devices')) return { exitCode: 0, stdout: '{"devices":{}}', stderr: '' };
    if (argv.includes('runtimes')) return { exitCode: 0, stdout: '{"runtimes":[]}', stderr: '' };
    return { exitCode: 1, stdout: '', stderr: '' };
  },
}));

let home: string;
const cleanup: (() => Promise<void> | void)[] = [];
const notices: string[] = [];

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'po-ios-root-'));
  commands.length = 0;
  notices.length = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const step of cleanup.splice(0).reverse()) await step();
  rmSync(home, { recursive: true, force: true });
});

/** The session root binds the iOS namespace once po/db migrated it and registered its purge hook. */
async function buildsBound(global: PoServerScope) {
  const db = global.resolve(PO_DB_CONTRACT)!;
  await vi.waitFor(async () =>
    expect(
      await db.connection.get(
        'SELECT has_session_hook FROM po_db_namespaces WHERE prefix = ?',
        contributions[0].prefix,
      ),
    ).toEqual({
      has_session_hook: 1,
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function served(
  level: PoApiScope,
  parent?: PoServerScope,
  {
    tracer,
    rootSessionId,
    publish,
    temporaryDirectory,
  }: {
    tracer?: Tracer.Tracer;
    rootSessionId?: string;
    publish?: (event: string, session: string, value: unknown) => void;
    temporaryDirectory?: string;
  } = {},
) {
  const pluginRegistry = createPoPluginRegistry();
  cleanup.push(() => pluginRegistry.dispose());
  const host = createPoServerHost({
    scope: level,
    pluginRegistry,
    channelHost: {
      sessions: () => [],
      publish: vi.fn(),
      directEvents: { publish: vi.fn(), subscribe: () => () => undefined, close: () => undefined },
      requestSessionApi: async () => new Response(null, { status: 404 }),
      onNotice: (message) => {
        notices.push(message);
      },
    },
    context: {
      scope: level,
      cwd: home,
      workspaceId: 'ws',
      sessionId: 'session-1',
      ...(publish ? { directEvents: { publish, subscribe: () => () => undefined, close: () => undefined } } : {}),
      onNotice: (message) => {
        notices.push(message);
      },
      environment: {
        PO_HOME: path.join(home, '.po'),
        HOME: home,
        ...(temporaryDirectory ? { [PO_SESSION_TEMP_DIR]: temporaryDirectory } : {}),
        ...(rootSessionId ? { [SUBAGENT_ROOT_SESSION_ENV]: rootSessionId } : {}),
      },
      homeDirectory: home,
    },
  });
  const scope = await PoServerScope.open(level, parent);
  const platform = {
    ...createNodePlatform({ homeDirectory: home }),
    dbMigrationSources: [{ ownerPackage: '@agimon-ai/po-ios', required: true, contributions, models: models.sqlite }],
  };
  await scope.serve({
    host,
    platform:
      tracer === undefined
        ? platform
        : {
            ...platform,
            telemetry: {
              tracer,
              logger: Logger.make(() => undefined),
              endpointSource: 'none',
              flush: async () => undefined,
            },
          },
  });
  if (level === 'session') {
    await scope.bind(PoHeadlessHost, {
      context: host.context,
      assertActive: vi.fn(),
      registerResource: () => ({ dispose: vi.fn() }),
      registerActivity: () => ({ dispose: vi.fn() }),
      forOwner() {
        return this;
      },
    } as unknown as PoHeadlessHostService);
  }
  cleanup.push(() => host.dispose());
  if (parent === undefined) cleanup.push(() => scope.dispose());
  let globals: ReturnType<typeof createHostServicesRegistry> | undefined;
  if (level === 'host') {
    await scope.bind(
      PO_HOST_CONFIG_CONTRACT,
      createHostConfigService({
        fs: platform.env(home),
        path: platform.path!,
        homeDirectory: home,
        environment: host.context.environment ?? {},
      }),
    );
    globals = createHostServicesRegistry({
      identify: (owner) => (owner.scope === 'host' ? 'host' : owner.context.workspaceId),
      rank: (ownerId) => (ownerId === 'host' ? 0 : 1),
      open: async () => ({
        scope: scope.service(),
        host,
        provide: (contract, value) => scope.bind(contract, value),
        dispose: async () => undefined,
      }),
      onNotice: (message) => {
        throw new Error(message);
      },
    });
    await scope.bind(PO_HOST_SERVICES_CONTRACT, globals);
  }
  cleanup.push(async () => {
    if (scope.disposed) return;
    await scope.uninstall([serverPlugin.name]);
    await globals?.reconcile();
  });
  return scope;
}

async function provideCodemode(scope: PoServerScope, namespaces: Map<string, PoCodemodeNamespace>) {
  const service = {
    register: (_source: string, namespace: PoCodemodeNamespace) => {
      namespaces.set(namespace.name, namespace);
      return { dispose: () => namespaces.delete(namespace.name) };
    },
  } as unknown as PoCodemodeService;
  await scope.bind(PO_CODEMODE_CONTRACT, service);
}

type ArtifactStorage = typeof ARTIFACTS_CONTRACT.Service;

/** Only the session-root lookup the ios builds read; the rest of po-artifact's storage is never touched. */
function artifactStorage(rootForSession: ArtifactStorage['rootForSession']): ArtifactStorage {
  return { rootForSession } as Partial<ArtifactStorage> as ArtifactStorage;
}

function bindIos(namespaces: Map<string, PoCodemodeNamespace>) {
  return namespaces.get('ios')!.bind({
    sessionId: 'session-1',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  }) as Record<string, (input?: unknown) => Promise<unknown>>;
}

describe('po-ios server plugin', () => {
  it.each([undefined, 'ios: [unterminated'])('uses safe defaults for unreadable or broken config: %s', async (text) => {
    const config = path.join(home, '.po', 'config.yaml');
    if (text !== undefined) {
      mkdirSync(path.dirname(config), { recursive: true });
      writeFileSync(config, text);
    }
    const global = await served('host');
    await global.install([poDbPlugin]);
    await global.install(await admitted('host'));
    await vi.waitFor(() => expect(global.resolve(IOS_SETTINGS_CONTRACT)).toBeDefined());
    expect(global.resolve(IOS_SETTINGS_CONTRACT)).toEqual({
      configFile: config,
      applied: { pool: IOS_POOL_DEFAULTS, availability: {} },
    });
    expect(notices.filter((notice) => notice.includes('ignoring ios settings'))).toHaveLength(
      text === undefined ? 0 : 1,
    );
    expect(notices.join(' ')).not.toContain('unterminated');
  });

  it('keeps valid iOS settings without warning for unrelated errors or unknown keys', async () => {
    const config = path.join(home, '.po', 'config.yaml');
    mkdirSync(path.dirname(config), { recursive: true });
    writeFileSync(config, 'modes: false\nios:\n  futureSetting: true\n  pool:\n    maxBooted: 1\n');
    const global = await served('host');
    await global.install([poDbPlugin]);
    await global.install(await admitted('host'));
    await vi.waitFor(() => expect(global.resolve(IOS_SETTINGS_CONTRACT)?.applied.pool.maxBooted).toBe(1));
    expect(notices.join(' ')).not.toContain('ignoring ios settings');
  });

  it('withdraws the live pool from an already bound namespace without unregistering it', async () => {
    const global = await served('host');
    await global.install([poDbPlugin]);
    await global.install(await admitted('host'));
    const session = await served('session', await served('workspace', global));
    const namespaces = new Map<string, PoCodemodeNamespace>();
    await provideCodemode(session, namespaces);
    await session.install(await admitted('session'), {
      onPackageFailed: ({ reason }) => {
        throw new Error(reason);
      },
    });
    await vi.waitFor(() => expect(namespaces.has('ios')).toBe(true));
    const ios = bindIos(namespaces);
    await vi.waitFor(async () => expect(await ios.leases!()).toEqual([]));
    // Withdraw the pool dependency, not the exclusive iOS root leased by this session.
    await global.uninstall([poDbPlugin.name]);
    await vi.waitFor(() => expect(global.resolve(IOS_POOL_CONTRACT)).toBeUndefined());
    expect(global.resolve(IOS_SETTINGS_CONTRACT)).toBeUndefined();
    await expect(ios.leases!()).rejects.toThrow('The iOS pool is not running');
    expect(namespaces.has('ios')).toBe(true);
    await global.install([poDbPlugin]);
    await vi.waitFor(async () => expect(await ios.leases!()).toEqual([]));
  });

  it.each([undefined, 'parent'])(
    'drains admitted work during full disposal (root override: %s)',
    async (rootSessionId) => {
      const global = await served('host');
      await global.install([poDbPlugin]);
      const workspace = await served('workspace', global);
      const spans: Tracer.Span[] = [];
      let failTrace = false;
      const publish = vi.fn();
      const session = await served('session', workspace, {
        publish,
        rootSessionId,
        tracer: Tracer.make({
          span(options) {
            const span = Tracer.nativeTracer.span(options);
            if (options.name === 'po_ios.acquire_lease') {
              if (failTrace) throw new Error('Tracer unavailable');
              spans.push(span);
            }
            return span;
          },
        }),
      });
      const lease = {
        leaseId: 'private-lease',
        kind: 'simulator',
        udid: 'private-device',
        name: 'private-name',
        acquiredAt: 'now',
      } as const;
      const refused = new Error('private refusal');
      const acquire = vi.fn<IosPool['acquire']>().mockResolvedValue(lease).mockRejectedValueOnce(refused);
      let finish!: () => void;
      const finishing = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const aborted = vi.fn();
      const releaseAll = vi.fn(async () => undefined);
      await global.bind(IOS_POOL_CONTRACT, { acquire, releaseAll } as unknown as IosPool);
      const namespaces = new Map<string, PoCodemodeNamespace>();
      await provideCodemode(session, namespaces);
      await session.install(await admitted('session'), { onNotice: (message) => notices.push(message) });
      await vi.waitFor(() => expect(namespaces.has('ios')).toBe(true));
      const ios = bindIos(namespaces);
      await expect(ios.acquire!()).rejects.toBe(refused);
      await expect(ios.acquire!({ label: 'private-label' })).resolves.toEqual(lease);
      expect(spans.map((span) => Object.fromEntries(span.attributes))).toEqual([
        { outcome: 'failed' },
        { outcome: 'acquired' },
      ]);
      failTrace = true;
      await expect(ios.acquire!()).resolves.toEqual(lease);
      expect(acquire).toHaveBeenCalledTimes(3);

      failTrace = false;
      acquire.mockImplementationOnce(async (_owner, settings) => {
        settings?.signal?.addEventListener('abort', aborted, { once: true });
        await finishing;
        settings?.signal?.throwIfAborted();
        return lease;
      });
      const pending = ios.acquire!().then(
        () => 'unexpected lease',
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(4));
      expect(spans[2]?.status._tag).toBe('Started');
      const stopping = session.dispose();
      try {
        await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce());
        expect(releaseAll).not.toHaveBeenCalled();
      } finally {
        finish();
        await stopping;
      }
      expect(await pending).toEqual(new Error('The iOS session is no longer available.'));
      expect(spans[2]?.attributes.get('outcome')).toBe('cancelled');
      expect(notices).toEqual([]);
      await session.dispose();
      expect(publish).toHaveBeenCalledExactlyOnceWith(iosActivityReaderEvent, 'session-1', expect.anything());
      expect(publish.mock.calls[0]![2].retirement.aborted).toBe(true);
      if (rootSessionId) expect(releaseAll).not.toHaveBeenCalled();
      else expect(releaseAll).toHaveBeenCalledExactlyOnceWith('session-1');
    },
  );
  it.each([false, true])(
    'sweeps only the last late-bound pool without direct events (replace: %s)',
    async (replace) => {
      const global = await served('host');
      const session = await served('session', await served('workspace', global));
      await global.install([poDbPlugin]);
      const namespaces = new Map<string, PoCodemodeNamespace>();
      await provideCodemode(session, namespaces);
      await session.install(await admitted('session'), { onNotice: (message) => notices.push(message) });
      const ios = bindIos(namespaces);
      const releaseAll = vi.fn();
      const replacement = vi.fn();
      const withdraw = await global.bind(IOS_POOL_CONTRACT, { releaseAll } as unknown as IosPool);
      await withdraw();
      await expect(ios.leases!()).rejects.toThrow('The iOS pool is not running');
      if (replace) await global.bind(IOS_POOL_CONTRACT, { releaseAll: replacement } as unknown as IosPool);
      await session.dispose();
      expect(notices).toEqual([]);
      expect(replace ? releaseAll : replacement).not.toHaveBeenCalled();
      expect(replace ? replacement : releaseAll).toHaveBeenCalledExactlyOnceWith('session-1');
    },
  );
  it('removes an admitted frame scratch file after session services retire', async () => {
    const global = await served('host');
    await global.install([poDbPlugin]);
    const publish = vi.fn();
    const session = await served('session', await served('workspace', global), { publish, temporaryDirectory: home });
    const screenshot = vi.fn(async (_udid: string, file: string, _size: number, signal: AbortSignal) => {
      writeFileSync(file, 'partial');
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const pool = {
      withLease: (_owner: string, _id: string, run: (lease: unknown) => Promise<unknown>) =>
        run({ kind: 'simulator', udid: 'test' }),
      simctl: { screenshot },
      releaseAll: vi.fn(),
    };
    await global.bind(IOS_POOL_CONTRACT, pool as unknown as IosPool);
    await session.install(await admitted('session'), { onNotice: (message) => notices.push(message) });
    const ui = publish.mock.calls[0]![2] as IosActivityRuntime;
    const pending = ui.frame('lease');
    await vi.waitFor(() => expect(screenshot).toHaveBeenCalledOnce());
    const file = screenshot.mock.calls[0]![1];
    expect(existsSync(file)).toBe(true);
    await session.dispose();
    await expect(pending).resolves.toEqual({ state: 'released' });
    expect(existsSync(file)).toBe(false);
    expect(notices).toEqual([]);
  });
  it('releases the root lease even when code-mode unregister fails', async () => {
    const global = await served('host');
    await global.install([poDbPlugin]);
    const releaseAll = vi.fn(async () => undefined);
    await global.bind(IOS_POOL_CONTRACT, { releaseAll } as unknown as IosPool);
    const publish = vi.fn();
    const session = await served('session', await served('workspace', global), { publish });
    const dispose = vi.fn().mockImplementationOnce(() => {
      throw new Error('Cannot unregister iOS namespace');
    });
    const register = vi.fn(() => ({ dispose }));
    await session.bind(PO_CODEMODE_CONTRACT, { register } as unknown as PoCodemodeService);
    expect(
      await session.install(await admitted('session'), { onNotice: (message) => notices.push(message) }),
    ).toContain(serverPlugin.name);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    await session.uninstall([serverPlugin.name]);
    expect(notices).toEqual([expect.stringContaining('Cannot unregister iOS namespace')]);
    expect(publish.mock.calls[0]![2].retirement.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
    expect(releaseAll).toHaveBeenCalledExactlyOnceWith('session-1');
  });
  it('prepares builds lazily once, retries absent storage, and enforces artifact file boundaries', async () => {
    const global = await served('host');
    await global.install([poDbPlugin]);
    const session = await served('session', await served('workspace', global));
    const namespaces = new Map<string, PoCodemodeNamespace>();
    await provideCodemode(session, namespaces);
    await session.install(await admitted('session'));
    await vi.waitFor(() => expect(namespaces.has('ios')).toBe(true));
    await buildsBound(global);
    const ios = bindIos(namespaces);
    await expect(ios.buildDirectory!()).rejects.toThrow('no registered iOS builds');
    const rootForSession = vi.fn<() => Promise<string | undefined>>().mockResolvedValueOnce(undefined);
    let finish!: (directory: string) => void;
    rootForSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const withdraw = await global.bind(ARTIFACTS_CONTRACT, artifactStorage(rootForSession));
    cleanup.push(withdraw);
    expect(rootForSession).not.toHaveBeenCalled();
    await expect(ios.buildDirectory!()).rejects.toThrow('no registered iOS builds');
    const first = ios.buildDirectory!();
    const second = ios.buildDirectory!();
    await vi.waitFor(() => expect(rootForSession).toHaveBeenCalledTimes(2));
    const artifactRoot = path.join(home, 'artifacts');
    mkdirSync(artifactRoot);
    finish(artifactRoot);
    await expect(Promise.all([first, second])).resolves.toEqual([{ path: artifactRoot }, { path: artifactRoot }]);
    await expect(ios.buildDirectory!()).resolves.toEqual({ path: artifactRoot });
    expect(rootForSession).toHaveBeenCalledTimes(2);
    expect(rootForSession).toHaveBeenLastCalledWith('session-1', { PO_HOME: path.join(home, '.po'), HOME: home });
    writeFileSync(path.join(artifactRoot, 'Build.zip'), 'build');
    await expect(ios.registerBuild!({ artifactPath: 'Build.zip' })).resolves.toMatchObject({
      artifactPath: 'Build.zip',
      size: 5,
    });
    await expect(ios.registerBuild!({ artifactPath: '../outside.zip' })).rejects.toThrow('artifact-relative');
    const outside = path.join(home, 'outside.zip');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, path.join(artifactRoot, 'link.zip'));
    await expect(ios.registerBuild!({ artifactPath: 'link.zip' })).rejects.toThrow();
    await withdraw();
    await expect(ios.buildDirectory!()).rejects.toThrow('no registered iOS builds');
  });

  it.each(['withdrawal', 'disposal'] as const)('fences build preparation across service %s', async (action) => {
    const global = await served('host');
    await global.install([poDbPlugin]);
    const session = await served('session', await served('workspace', global));
    let finish!: (directory: string) => void;
    const rootForSession = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const withdraw = await global.bind(ARTIFACTS_CONTRACT, artifactStorage(rootForSession));
    cleanup.push(withdraw);
    const namespaces = new Map<string, PoCodemodeNamespace>();
    await provideCodemode(session, namespaces);
    await session.install(await admitted('session'));
    await vi.waitFor(() => expect(namespaces.has('ios')).toBe(true));
    await buildsBound(global);
    const ios = bindIos(namespaces);
    const pending = expect(ios.buildDirectory!()).rejects.toThrow('no registered iOS builds');
    await vi.waitFor(() => expect(rootForSession).toHaveBeenCalledOnce());
    if (action === 'withdrawal') await withdraw();
    else await session.uninstall([serverPlugin.name]);
    if (action === 'disposal') await vi.waitFor(() => expect(namespaces.has('ios')).toBe(false));
    else {
      const replacement = path.join(home, 'replacement');
      const release = await global.bind(
        ARTIFACTS_CONTRACT,
        artifactStorage(async () => replacement),
      );
      cleanup.push(release);
      await expect(ios.buildDirectory!()).resolves.toEqual({ path: replacement });
    }
    finish(path.join(home, 'artifacts'));
    await pending;
  });
  it('binds one global pool on po/db and registers the ios namespace for sessions', async () => {
    const global = await served('host');
    await global.install([poDbPlugin]);
    await global.install(await admitted('host'));
    await vi.waitFor(() => expect(global.resolve(IOS_POOL_CONTRACT)).toBeDefined());
    const pool = global.resolve(IOS_POOL_CONTRACT) as IosPool;
    expect((await pool.status()).deviceSet).toBe(path.join(home, '.po', 'ios', 'devices'));

    const session = await served('session', await served('workspace', global));
    const namespaces = new Map<string, PoCodemodeNamespace>();
    await provideCodemode(session, namespaces);
    await session.install(await admitted('session'));
    await vi.waitFor(() => expect(namespaces.has('ios')).toBe(true));
    expect(session.resolve(IOS_POOL_CONTRACT)).toBe(pool);
    expect(commands.every((argv) => argv[0] !== 'xcrun' || argv.includes('--set'))).toBe(true);
  });

  it('activates a workspace-only pool and hands ownership to and from a global installation', async () => {
    const global = await served('host');
    await global.install([poDbPlugin]);
    const workspace = await served('workspace', global);
    await workspace.install(await admitted('workspace'));
    await vi.waitFor(() => expect(global.resolve(IOS_POOL_CONTRACT)).toBeDefined());
    const workspacePool = global.resolve(IOS_POOL_CONTRACT);
    expect(workspace.resolve(IOS_POOL_CONTRACT)).toBe(workspacePool);

    await global.install(await admitted('host'));
    await vi.waitFor(() => {
      expect(global.resolve(IOS_POOL_CONTRACT)).toBeDefined();
      expect(global.resolve(IOS_POOL_CONTRACT)).not.toBe(workspacePool);
    });
    const globalPool = global.resolve(IOS_POOL_CONTRACT);
    await global.uninstall([serverPlugin.name]);
    await vi.waitFor(() => {
      expect(global.resolve(IOS_POOL_CONTRACT)).toBeDefined();
      expect(global.resolve(IOS_POOL_CONTRACT)).not.toBe(globalPool);
    });
    await workspace.uninstall([serverPlugin.name]);
    await vi.waitFor(() => expect(global.resolve(IOS_POOL_CONTRACT)).toBeUndefined());
  });

  it('keeps saved settings pending until explicit fresh activation and preserves the applied snapshot', async () => {
    const config = path.join(home, '.po', 'config.yaml');
    mkdirSync(path.dirname(config), { recursive: true });
    const yaml = (limit: number, state: string) =>
      `ios:\n  pool:\n    maxBooted: ${limit}\n    maxDevices: 4\n  device:\n    developmentTeam: ABCDE12345\n    availability:\n      00008110-001A000000000001: ${state}\n`;
    writeFileSync(config, yaml(1, 'available'));
    const global = await served('host');
    await global.install([poDbPlugin]);
    await global.install(await admitted('host'));
    await vi.waitFor(() => expect(global.resolve(IOS_SETTINGS_CONTRACT)).toBeDefined());
    const originalPool = global.resolve(IOS_POOL_CONTRACT);
    const originalSettings = global.resolve(IOS_SETTINGS_CONTRACT);
    expect(originalSettings).toMatchObject({
      configFile: config,
      applied: { pool: { maxBooted: 1 }, availability: { '00008110-001A000000000001': 'available' } },
    });
    writeFileSync(config, yaml(2, 'excluded'));
    expect(global.resolve(IOS_POOL_CONTRACT)).toBe(originalPool);
    expect(global.resolve(IOS_SETTINGS_CONTRACT)).toBe(originalSettings);
    expect(originalSettings?.applied.pool.maxBooted).toBe(1);
    await global.uninstall([serverPlugin.name]);
    await vi.waitFor(() => expect(global.resolve(IOS_SETTINGS_CONTRACT)).toBeUndefined());
    await global.install(await admitted('host'));
    await vi.waitFor(() => expect(global.resolve(IOS_SETTINGS_CONTRACT)?.applied.pool.maxBooted).toBe(2));
    expect(global.resolve(IOS_SETTINGS_CONTRACT)?.applied.availability).toEqual({
      '00008110-001A000000000001': 'excluded',
    });
  });

  it('reads the pool size from the global config and checks install paths through po/fs', async () => {
    vi.stubEnv('PO_HOME', path.join(home, 'unadmitted-home'));
    mkdirSync(path.join(home, '.po'), { recursive: true });
    writeFileSync(path.join(home, '.po', 'config.yaml'), 'ios:\n  pool:\n    maxBooted: 1\n    maxDevices: 3\n');
    const global = await served('host');
    await global.install([poDbPlugin]);
    await global.install(await admitted('host'));
    await vi.waitFor(() => expect(global.resolve(IOS_POOL_CONTRACT)).toBeDefined());
    const pool = global.resolve(IOS_POOL_CONTRACT) as IosPool;
    expect(await pool.status()).toMatchObject({ maxBooted: 1, maxDevices: 3 });

    const session = await served('session', await served('workspace', global));
    const namespaces = new Map<string, PoCodemodeNamespace>();
    await provideCodemode(session, namespaces);
    await session.install(await admitted('session'));
    await vi.waitFor(() => expect(namespaces.has('ios')).toBe(true));
    const ios = namespaces.get('ios')!.bind({
      sessionId: 'session-1',
      signal: new AbortController().signal,
      onDispose: () => undefined,
    }) as Record<string, (input?: unknown) => Promise<unknown>>;
    await expect(ios.install!({ path: path.join(home, 'Missing.app') })).rejects.toThrow(/does not exist/u);
    expect(await ios.leases!()).toEqual([]);
    await session.uninstall([serverPlugin.name]);
    await vi.waitFor(() => expect(namespaces.has('ios')).toBe(false));
  });
});
