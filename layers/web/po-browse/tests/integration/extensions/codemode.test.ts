import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  createHostServicesRegistry,
  PO_HOST_SERVICES_CONTRACT,
  PoServerScope,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { beforeEach, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { BROWSE_CONTRACT, BROWSE_MANAGER_CONTRACT } from '../../../src/schemas/contracts';
import { fakeBrowseRuntime, type FakeBrowseRuntime } from '../../fixtures/fakeBrowseRuntime';

const runtimes = vi.hoisted(() => [] as FakeBrowseRuntime[]);
const boundCloses = vi.hoisted(() => [] as ReturnType<typeof vi.fn>[]);

beforeEach(() => {
  runtimes.length = 0;
  boundCloses.length = 0;
});

vi.mock('@agimon-ai/po-browse-tool', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-browse-tool')>()),
  createBrowseRuntime: () => {
    const created = fakeBrowseRuntime();
    Object.defineProperty(created.runtime, 'profileService', {
      value: { getProfilesDir: () => '/shared/browser-profiles' },
    });
    runtimes.push(created);
    return created.runtime;
  },
  createBoundBrowserBacking: async () => {
    let views = 0;
    let closed = false;
    const close = vi.fn(async () => {
      closed = true;
    });
    boundCloses.push(close);
    return {
      get views() {
        return views;
      },
      tabs: 0,
      close: async () => {
        if (!closed) await close();
      },
      view(options: import('@agimon-ai/po-browse-tool').BoundBrowserViewOptions) {
        views += 1;
        let disposed: Promise<void> | undefined;
        return {
          tools: [],
          execute: async () => ({ content: [] }),
          dispose() {
            if (disposed) return disposed;
            disposed = Promise.resolve().then(async () => {
              views -= 1;
              if (views === 0) await close();
            });
            options.onDispose?.(disposed);
            return disposed;
          },
        };
      },
    };
  },
}));

/** A session agent that registers nothing beyond what the test records. */
function agent(overrides: Partial<Record<keyof PoHeadlessHostService, unknown>> = {}): PoHeadlessHostService {
  const registration = () => ({ dispose: vi.fn() });
  return {
    assertActive: vi.fn(),
    registerCommand: registration,
    registerResource: registration,
    registerHook: registration,
    registerTool: registration,
    registerToolRestriction: registration,
    registerActivity: registration,
    ...overrides,
  } as unknown as PoHeadlessHostService;
}

function registry() {
  const namespaces = new Map<string, PoCodemodeNamespace>();
  const service: PoCodemodeService = {
    register(_source, namespace) {
      namespaces.set(namespace.name, namespace);
      return { dispose: () => void namespaces.delete(namespace.name) };
    },
    list: () => [...namespaces.values()],
    registerScripts: () => ({ dispose: () => undefined }),
    listScripts: () => [],
    subscribe: () => () => undefined,
  };
  return { service, namespaces };
}

it('registers browser into the session code-mode registry without launching, and shuts the runtime down on unmount', async () => {
  const scope = await PoServerScope.open('session');
  const registration = () => ({ mounted: true, dispose: vi.fn() });
  await scope.serve({
    platform: createNodePlatform(),
    host: {
      scope: 'session',
      context: { scope: 'session', sessionId: 's1', cwd: '/repo', onNotice: vi.fn() },
      registerApi: vi.fn(registration),
      registerChannel: vi.fn(registration),
      registerMethod: vi.fn(registration),
      mounted: () => [],
      mountedChannels: () => [],
    } as unknown as PoServerHostService,
  });
  const registerHook = vi.fn(() => ({ dispose: vi.fn() }));
  await scope.bind(PoHeadlessHost, agent({ registerHook }));
  const { service, namespaces } = registry();
  const ownedClose = vi.fn(async () => undefined);
  const foreignClose = vi.fn(async () => undefined);
  const entries = new Map<
    string,
    { id: string; ownerId: string; page: { isClosed(): boolean; close(): Promise<void> } }
  >();
  await scope.bind(PO_CODEMODE_CONTRACT, service);
  try {
    await scope.install([serverPlugin]);
    await vi.waitFor(() => expect(namespaces.has('browser')).toBe(true));
    expect(registerHook).not.toHaveBeenCalled();
    // The global root is built at this level too, and both acquire one runtime.
    expect(runtimes).toHaveLength(1);
    const [{ fake, launch }] = runtimes as [FakeBrowseRuntime];
    expect(launch).not.toHaveBeenCalled();
    expect(namespaces.get('browser')!.deny).toContain('exposeFunction');
    const ownedPage = { isClosed: vi.fn(() => false), close: ownedClose };
    const foreignPage = { isClosed: vi.fn(() => false), close: foreignClose };
    entries.set('owned', { id: 'owned', ownerId: 'po-s1', page: ownedPage });
    entries.set('foreign', { id: 'foreign', ownerId: 'po-s2', page: foreignPage });
    fake.pageRegistry.findByOwner.mockImplementation((_owner: string) => [...entries.values()]);
    fake.pageRegistry.remove.mockImplementation((id: string) => void entries.delete(id));
  } finally {
    await scope.dispose();
  }
  expect(namespaces.has('browser')).toBe(false);
  expect(runtimes[0]!.fake.pageRegistry.findByOwner).toHaveBeenCalledWith('po-s1');
  expect(ownedClose).toHaveBeenCalledOnce();
  expect(foreignClose).not.toHaveBeenCalled();
  expect(entries.has('owned')).toBe(false);
  expect(entries.has('foreign')).toBe(true);
  expect(runtimes[0]!.fake.dispose).toHaveBeenCalledOnce();
});

it('publishes po/browse for its own session only, and refuses downloads while the session has no artifacts folder', async () => {
  const scope = await PoServerScope.open('session');
  const registration = () => ({ mounted: true, dispose: vi.fn() });
  await scope.serve({
    platform: createNodePlatform(),
    host: {
      scope: 'session',
      context: { scope: 'session', sessionId: 's1', cwd: '/repo', onNotice: vi.fn() },
      registerApi: vi.fn(registration),
      registerChannel: vi.fn(registration),
      registerMethod: vi.fn(registration),
      mounted: () => [],
      mountedChannels: () => [],
    } as unknown as PoServerHostService,
  });
  await scope.bind(PoHeadlessHost, agent());
  const { service, namespaces } = registry();
  await scope.bind(PO_CODEMODE_CONTRACT, service);
  try {
    await scope.install([serverPlugin]);
    await vi.waitFor(() => expect(namespaces.has('browser')).toBe(true));
    const browse = scope.resolve(BROWSE_CONTRACT);
    expect(browse).toBeDefined();
    const run = (sessionId: string) => ({ sessionId, signal: new AbortController().signal, onDispose: vi.fn() });

    expect(() => browse!.bind(run('s2'))).toThrow('another session');
    const session = browse!.bind(run('s1'));
    expect(Object.keys(session).sort()).toEqual(
      [
        'click',
        'closeOwnedPages',
        'download',
        'fill',
        'getNetworkRequest',
        'inspect',
        'launch',
        'listNetworkRequests',
        'navigate',
        'pressKey',
        'replayCapturedRequest',
        'screenshot',
        'snapshot',
        'waitFor',
      ].sort(),
    );
    // A run without operation hooks, such as a hook's own, may look but not act.
    await expect(session.download({ uid: 'e290' })).rejects.toThrow('read-only');
    const hooked = browse!.bind({
      ...run('s1'),
      operation: async <T>(_call: unknown, perform: (args: readonly unknown[]) => Promise<T>) => ({
        value: await perform([]),
        notes: [],
      }),
    });
    await expect(hooked.download({ uid: 'e290' })).rejects.toThrow('artifacts folder');
  } finally {
    await scope.dispose();
  }
});

it('elects one host browse-manager for sibling sessions, releases departing sessions, and drains on host unmount', async () => {
  const hostScope = await PoServerScope.open('host');
  const notices: string[] = [];
  const registration = () => ({ mounted: true, dispose: vi.fn() });
  const host = {
    scope: 'host',
    context: { scope: 'host', cwd: '/repo', onNotice: (message: string) => notices.push(message) },
    registerApi: vi.fn(registration),
    registerChannel: vi.fn(registration),
    registerMethod: vi.fn(registration),
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  const files = {
    createDir: vi.fn(async () => ({ ok: true, value: undefined })),
    canonicalPath: vi.fn(async (directory: string) => ({ ok: true, value: directory })),
  };
  // The host publishes its platform's files as po/fs; this one records the manager's directory calls.
  const platform = createNodePlatform();
  await hostScope.serve({
    host,
    platform: { ...platform, env: (cwd: string) => Object.assign(platform.env(cwd), files) },
  });
  const hostServices = createHostServicesRegistry({
    identify: (owner) => (owner.scope === 'host' ? 'host' : owner.context.workspaceId),
    rank: (ownerId) => (ownerId === 'host' ? 0 : 1),
    open: async () => ({
      // The activation reads host services (po/fs) through resolve only, which the host scope serves.
      scope: { resolve: hostScope.resolve.bind(hostScope) } as PoServerScopeService,
      host,
      provide: (contract, value) => hostScope.bind(contract, value),
      dispose: async () => undefined,
    }),
    onNotice: (message) => notices.push(message),
  });
  const register = vi.spyOn(hostServices, 'register');
  await hostScope.bind(PO_HOST_SERVICES_CONTRACT, hostServices);
  const workspace = await PoServerScope.open('workspace', hostScope);
  const sessions: PoServerScope[] = [];
  try {
    await hostScope.install([serverPlugin]);
    await hostServices.reconcile();
    await vi.waitFor(() => expect(hostScope.resolve(BROWSE_MANAGER_CONTRACT)).toBeDefined());
    // The plugin offers through its own owner view of the level's host.
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'host', context: { ...host.context, onNotice: expect.any(Function) } }),
      expect.objectContaining({ packageName: serverPlugin.name }),
      expect.objectContaining({ owner: expect.objectContaining({ kind: 'package', packageName: serverPlugin.name }) }),
      expect.objectContaining({ admitRequest: expect.any(Function) }),
    );
    expect(register.mock.calls[0]![0].context.onNotice).not.toBe(host.context.onNotice);
    expect(hostServices.owner(serverPlugin.name)).toBe('host');
    const manager = hostScope.resolve(BROWSE_MANAGER_CONTRACT)!;
    const releaseSession = vi.spyOn(manager, 'releaseSession');
    for (const sessionId of ['a', 'b']) {
      const session = await PoServerScope.open('session', workspace);
      await session.serve({
        platform: createNodePlatform(),
        host: {
          ...host,
          scope: 'session',
          context: { scope: 'session', sessionId, cwd: '/repo', onNotice: vi.fn() },
        } as unknown as PoServerHostService,
      });
      await session.bind(PoHeadlessHost, agent());
      await session.install([serverPlugin]);
      expect(session.resolve(BROWSE_MANAGER_CONTRACT)).toBe(manager);
      sessions.push(session);
      await session.resolve(BROWSE_MANAGER_CONTRACT)!.createBoundBrowser(
        sessionId,
        {
          profileName: 'work',
          profilesDirectory: '/restricted/browser-profiles',
          allowedOrigins: ['https://example.test'],
          resolveSecret: async () => 'unused',
        },
        manager.mountSession(sessionId),
      );
    }
    expect(register).toHaveBeenCalledTimes(1);
    expect(manager.snapshot()).toMatchObject([{ sessions: 2, state: 'open' }]);
    expect(boundCloses).toHaveLength(1);
    expect(files.canonicalPath).toHaveBeenCalledWith('/shared/browser-profiles', expect.anything());

    await sessions[0]!.dispose();
    expect(releaseSession).toHaveBeenCalledExactlyOnceWith('a', expect.any(Symbol));
    await expect(manager.releaseSession('b')).rejects.toMatchObject({ reason: 'browser_session_closed' });
    expect(manager.snapshot()).toMatchObject([{ sessions: 1, state: 'open' }]);
    expect(boundCloses[0]).not.toHaveBeenCalled();

    // The surviving session still holds a view from this build when its host surface is unmounted.
    await hostScope.uninstall([serverPlugin.name]);
    await hostServices.reconcile();
    expect(hostScope.resolve(BROWSE_MANAGER_CONTRACT)).toBeUndefined();
    expect(sessions[1]!.resolve(BROWSE_MANAGER_CONTRACT)).toBeUndefined();
    expect(boundCloses[0]).toHaveBeenCalledOnce();
    expect(manager.snapshot()).toEqual([]);
    await expect(
      manager.createBoundBrowser('c', {
        profileName: 'work',
        profilesDirectory: '/restricted/browser-profiles',
        allowedOrigins: [],
        resolveSecret: async () => 'unused',
      }),
    ).rejects.toMatchObject({ reason: 'browser_manager_unavailable' });
    expect(notices).toEqual([]);
  } finally {
    await hostScope.dispose();
    await hostServices.reconcile();
  }
});
