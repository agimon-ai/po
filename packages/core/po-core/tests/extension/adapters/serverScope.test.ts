import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineRoot, defineService } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import type { PoClientPluginInventory } from '../../../src/schemas/brain';
import { PO_IPC_WORKERS_CONTRACT, PO_PROTOCOL_CONTRACT } from '../../../src/schemas/hostServiceContracts';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '../../../src/schemas/hostServices';
import { defineServerEvent, defineServerQuery, defineServiceContract } from '../../../src/schemas/serverScope';
import { makeGenerationGate } from '../../../src/server/generationGate';
import type { LoadedServerPackage } from '../../../src/server/serverPackages';
import { PoServerScope } from '../../../src/server/serverScope';
import { EMPTY_PACKAGE_RESOURCE } from '../../../src/services/packageResource/shared';
import { createPoServerHost } from '../../../src/services/serverHost';
import { HOST_SLOTS, HOST_SLOT_METADATA, activityGroupSlotMetadata } from '../../../src/web/hostSlots';
import { scopePlugin } from '../../support/effectPlugin';

const ping = defineServerEvent<string>('test/scope-ping');

const runtime = defineServiceContract<{ id: string }>('test/runtime', { scope: 'host' });
const inventory = defineServiceContract<{ id: string }>('test/inventory', { scope: 'workspace' });

async function tree() {
  const global = await PoServerScope.open('host');
  const workspace = await PoServerScope.open('workspace', global);
  const session = await PoServerScope.open('session', workspace);
  return { global, workspace, session };
}

describe('PoServerScope', () => {
  it('binds only the IPC worker capability provided by the host', async () => {
    const platform = createNodePlatform();
    const host = createPoServerHost({
      scope: 'session',
      context: { scope: 'session', cwd: process.cwd(), onNotice() {} },
    });
    const scope = await PoServerScope.open('session');
    try {
      await scope.serve({ host, platform });
      expect(platform.ipcWorkers).toBeDefined();
      expect(scope.resolve(PO_IPC_WORKERS_CONTRACT)).toBe(platform.ipcWorkers);
    } finally {
      await scope.dispose();
      host.dispose();
    }
  });
  it('reports installed content revisions, including restored builds, without exposing module paths', async () => {
    const scope = await PoServerScope.open('session');
    const loaded: LoadedServerPackage = {
      declaration: {
        packageName: 'known',
        contentRevision: 'revision-v1',
        module: '/secret/module.mjs',
        entry: './server.mjs',
        scopes: ['session'],
        owners: [],
        required: true,
      },
      plugin: scopePlugin('known'),
    };
    try {
      await scope.install([loaded, scopePlugin('unknown')]);
      const expected = [
        { packageName: 'known', contentRevision: 'revision-v1', reloadIdentity: 'revision-v1' },
        { packageName: 'unknown', contentRevision: null, reloadIdentity: null },
      ];
      expect(scope.loadedPackages()).toEqual(expected);
      const snapshot = scope.loadedPackages();
      snapshot[0]!.contentRevision = 'forged';
      expect(scope.loadedPackages()).toEqual(expected);
      await scope.install([
        {
          declaration: { ...loaded.declaration, contentRevision: 'revision-v2' },
          plugin: scopePlugin('known', () => {
            throw new Error('broken update');
          }),
        },
      ]);
      expect(scope.loadedPackages()).toHaveLength(expected.length);
      expect(scope.loadedPackages()).toEqual(expect.arrayContaining(expected));
      expect(JSON.stringify(scope.loadedPackages())).not.toContain('/secret');
      await scope.uninstall(['known']);
      expect(scope.loadedPackages()).toEqual([{ packageName: 'unknown', contentRevision: null, reloadIdentity: null }]);
    } finally {
      await scope.dispose();
    }
  });

  it('retains detached exact browser inventories through ancestry, replacement and withdrawal', async () => {
    const { global, workspace, session } = await tree();
    const sibling = await PoServerScope.open('session', workspace);
    const admitted: PoClientPluginInventory = {
      available: true,
      packages: [
        {
          owner: { kind: 'package', packageName: '@example/web-only', origin: 'personal' },
          web: {
            version: 1,
            slots: [],
            fills: [{ id: 'mine', slot: 'page', scope: 'session', placement: 'verified' }],
            diagnostics: [],
          },
        },
      ],
    };
    const hosts = [global, workspace, session, sibling].map((scope) =>
      createPoServerHost({
        scope: scope.level,
        context: {
          scope: scope.level,
          cwd: '/secret/path',
          onNotice() {},
          clientPlugins: scope === session ? admitted : { available: true, packages: [] },
        },
      }),
    );
    try {
      for (const [index, scope] of [global, workspace, session, sibling].entries())
        await scope.serve({ host: hosts[index]!, platform: createNodePlatform() });
      const result = session.snapshot();
      expect(result.clientPackages).toEqual([
        { scope: { id: session.label, level: 'session' }, ...admitted.packages[0] },
      ]);
      expect(result.packages).toEqual([]);
      expect(global.snapshot().clientPackages).toEqual([]);
      expect(sibling.snapshot().clientPackages).toEqual([]);
      result.clientPackages![0]!.web!.fills[0]!.id = 'changed';
      expect(session.snapshot().clientPackages![0]!.web!.fills[0]!.id).toBe('mine');
      expect(JSON.stringify(result)).not.toContain('/secret/path');
      admitted.packages[0]!.web = null;
      expect(session.snapshot().clientPackages![0]!.web).toBeNull();
      admitted.packages = [];
      expect(session.snapshot().clientPackages).toEqual([]);
      admitted.available = false;
      expect(session.snapshot().clientPackages).toBeUndefined();
    } finally {
      await global.dispose();
      for (const host of hosts) host.dispose();
    }
  });

  it('snapshots ancestry, original owners and declared waiting injections without reading values', async () => {
    const { global, workspace, session } = await tree();
    const sibling = await PoServerScope.open('session', workspace);
    const secret = {
      get password(): never {
        throw new Error('must not inspect values');
      },
    };
    const shared = defineServiceContract<unknown>('test/shared', { scope: 'host', description: 'Private shared.' });
    const local = defineServiceContract<unknown>('test/shared', { scope: 'session', description: 'Local shared.' });
    const host = createPoServerHost({
      scope: 'host',
      context: { scope: 'host', cwd: '/secret/path', onNotice: () => {} },
    });
    const sessionHost = createPoServerHost({
      scope: 'session',
      context: { scope: 'session', cwd: '/secret/path', onNotice: () => {} },
    });
    try {
      await global.serve({ host, platform: createNodePlatform() });
      await session.serve({ host: sessionHost, platform: createNodePlatform() });
      // Private: bound through the scope service. Public: implemented by the root and listed in `provides`.
      const build = (publicContract: boolean) =>
        publicContract
          ? defineEffectServerPlugin({
              name: 'provider',
              provides: { host: [shared] },
              host: {
                roots: [defineRoot(Effect.void, { services: [defineService(shared, Effect.succeed(secret))] })],
                contributions: {},
              },
            })
          : scopePlugin(
              'provider',
              async (scope) => {
                await scope.provide(shared, secret);
              },
              { level: 'host' },
            );
      await global.install([build(false)]);
      await sibling.bind(defineServiceContract<unknown>('test/sibling-secret', { scope: 'session' }), secret);
      const notYet = defineServiceContract<unknown>('test/not-yet', { scope: 'session' });
      await session.install([scopePlugin('waiting', () => undefined, { inject: [notYet] })]);
      const snapshot = session.snapshot();
      expect(snapshot.services.some((service) => service.name === 'test/sibling-secret')).toBe(false);
      expect(snapshot.scopes.map((scope) => scope.id)).toEqual([session.label, workspace.label, global.label]);
      expect(snapshot.services.find((service) => service.name === shared.name)).toMatchObject({
        scope: { id: global.label },
        owner: { kind: 'package', packageName: 'provider', origin: 'unknown' },
        public: false,
        description: 'Private shared.',
      });
      expect(snapshot.edges).toContainEqual(
        expect.objectContaining({ name: 'test/not-yet', status: 'waiting', service: null }),
      );
      expect(JSON.stringify(snapshot)).not.toMatch(/password|secret|callback|\/repo/);
      snapshot.services[0].owner.packageName = 'tampered';
      expect(JSON.stringify(session.snapshot())).not.toContain('tampered');
      await global.install([build(true)]);
      expect(session.snapshot().services.find((service) => service.name === shared.name)?.public).toBe(true);
      const withdraw = await session.bind(local, secret);
      await session.install([scopePlugin('reader', () => undefined, { inject: [shared] })]);
      expect(session.snapshot().edges.find((edge) => edge.name === shared.name)?.service).toBe(
        `${session.label}:service:${shared.name}`,
      );
      await withdraw();
      expect(session.snapshot().edges.find((edge) => edge.name === shared.name)?.service).toBe(
        `${global.label}:service:${shared.name}`,
      );
      await global.uninstall(['provider']);
      expect(session.snapshot().services.some((service) => service.name === shared.name)).toBe(false);
    } finally {
      await global.dispose();
      host.dispose();
      sessionHost.dispose();
    }
  });
  it('projects structural provenance without cloning values and detaches caller metadata', async () => {
    const { global, session } = await tree();
    const contract = Object.assign({}, runtime, {
      description: 'Original.',
      _type: { id: 'carrier' },
      callback: () => {},
    });
    const metadata = {
      owner: { kind: 'package' as const, packageName: 'provider', origin: 'personal' as const },
      contracts: [contract],
    };
    const value = { id: 'live', callback: () => {} };
    try {
      await global.bind(contract, value, metadata);
      metadata.owner.packageName = 'mutated';
      contract.description = 'mutated';
      expect(session.lookup(runtime.name)).toBe(value);
      expect(session.snapshot().services.find((service) => service.name === runtime.name)).toMatchObject({
        owner: { packageName: 'provider' },
        description: 'Original.',
        public: true,
      });
    } finally {
      await global.dispose();
    }
  });

  it('reports the narrowest reachable scope for each shadowed implementation after withdrawal', async () => {
    const { global, workspace, session } = await tree();
    const name = 'test/shadow';
    const at = (scope: 'host' | 'workspace' | 'session') => defineServiceContract<string>(name, { scope });
    try {
      await global.bind(at('host'), 'host');
      const withdrawWorkspace = await workspace.bind(at('workspace'), 'workspace');
      const withdrawSession = await session.bind(at('session'), 'session');
      const visibility = () =>
        session
          .snapshot()
          .services.filter((service) => service.name === name)
          .map((service) => [service.scope.id, service.visibleFrom.id]);
      expect(visibility()).toEqual([
        [session.label, session.label],
        [workspace.label, workspace.label],
        [global.label, global.label],
      ]);
      await withdrawSession();
      expect(visibility()).toEqual([
        [workspace.label, session.label],
        [global.label, global.label],
      ]);
      await withdrawWorkspace();
      expect(visibility()).toEqual([[global.label, session.label]]);
    } finally {
      await global.dispose();
    }
  });

  it('retains additive service descriptions without changing legacy contract shape', () => {
    const legacy = defineServiceContract('test/legacy', { scope: 'session' });
    expect(Object.assign({}, legacy)).toMatchObject({ name: 'test/legacy', scope: 'session' });
    expect('description' in legacy).toBe(false);
    // The same contract is the Effect key for its name.
    expect(legacy.key).toBe('test/legacy');
    expect(legacy.po).toEqual({ id: 'test/legacy', scope: 'session', description: '' });
    expect(
      defineServiceContract('test/described', { scope: 'workspace', description: 'Workspace inventory.' }),
    ).toMatchObject({
      name: 'test/described',
      scope: 'workspace',
      description: 'Workspace inventory.',
    });
  });
  it('keeps host slot identifiers and descriptions in one detached declaration table', () => {
    expect(Object.values(HOST_SLOTS)).toEqual([
      'home',
      'home-apps',
      'dashboard-tiles',
      'home-attention',
      'overlay',
      'rail',
      'rail-status',
      'context',
      'selection-bar',
      'activity',
      'activity-promo',
      'conversation-strip',
      'outback.voice',
      'composer-actions',
      'composer-menu',
      'composer-attention',
      'dialog-prompt',
      'session-setup-actions',
      'message-context-card',
      'session-menu',
      'session-header-actions',
      'new-session',
      'page',
      'backdrop',
      'ambient',
      'composer-region',
      'empty-state-region',
      'onboarding-region',
      'account-region',
    ]);
    expect(Object.values(HOST_SLOT_METADATA).every((slot) => slot.description.trim() && slot.scope === 'host')).toBe(
      true,
    );
    expect(activityGroupSlotMetadata('style system', 'session')).toEqual({
      slot: 'activity.style system',
      description: 'Activity sections in the style system group.',
      parent: 'activity',
      kind: 'component',
      scope: 'session',
    });
    expect(JSON.parse(JSON.stringify(HOST_SLOT_METADATA))).toEqual(HOST_SLOT_METADATA);
  });
  it('isolates the portable MCP contract and withdraws it with its provider', async () => {
    const { global, workspace, session } = await tree();
    const sibling = await PoServerScope.open('session', workspace);
    const SESSION_REGISTER_CONTRACT = defineServiceContract<{ register: () => void }>()('test/session-register', {
      scope: 'session',
      description: 'test session service',
    });
    const service = { register: vi.fn() };
    try {
      await session.install([
        scopePlugin('mcp-provider', async (scope) => {
          await scope.provide(SESSION_REGISTER_CONTRACT, service);
        }),
      ]);
      expect(session.resolve(SESSION_REGISTER_CONTRACT)).toBe(service);
      expect(sibling.resolve(SESSION_REGISTER_CONTRACT)).toBeUndefined();
      await session.uninstall(['mcp-provider']);
      expect(session.resolve(SESSION_REGISTER_CONTRACT)).toBeUndefined();
    } finally {
      await global.dispose();
    }
  });
  it('resolves a contract from the nearest owning ancestor and publishes it as a native service', async () => {
    const { global, workspace, session } = await tree();
    await global.bind(runtime, { id: 'global-runtime' });
    await workspace.bind(inventory, { id: 'workspace-inventory' });

    expect(session.resolve(runtime)).toEqual({ id: 'global-runtime' });
    expect(session.resolve(inventory)).toEqual({ id: 'workspace-inventory' });
    expect(session.lookup(runtime.name)).toEqual({ id: 'global-runtime' });
    expect(session.lookup(inventory.name)).toEqual({ id: 'workspace-inventory' });
    expect(() => global.resolve(inventory)).toThrow("A host scope cannot see the workspace contract 'test/inventory'.");
    expect(global.lookup(inventory.name)).toBeUndefined();
    await global.dispose();
  });

  it('serves the default package reader only where no ancestor already binds one', async () => {
    const { global, workspace, session } = await tree();
    const reader = { path: () => '/pkg/file', read: async () => 'text' };
    const platform = { ...createNodePlatform(), packageResource: undefined };
    const serve = (scope: PoServerScope, level: 'workspace' | 'session') =>
      scope.serve({
        host: createPoServerHost({ scope: level, context: { scope: level, cwd: '/repo', onNotice: vi.fn() } }),
        platform,
      });
    const root = await PoServerScope.open('session');
    try {
      await global.bind(PO_PACKAGE_RESOURCE_CONTRACT, reader);
      await serve(workspace, 'workspace');
      await serve(session, 'session');
      // A served level without its own reader borrows the host's instead of hiding it behind the empty default.
      expect(session.resolve(PO_PACKAGE_RESOURCE_CONTRACT)).toBe(reader);
      await serve(root, 'session');
      expect(root.resolve(PO_PACKAGE_RESOURCE_CONTRACT)).toBe(EMPTY_PACKAGE_RESOURCE);
    } finally {
      await root.dispose();
      await global.dispose();
    }
  });

  it('mirrors existing bindings into a scope opened later, before open resolves', async () => {
    const { global, workspace } = await tree();
    await global.bind(runtime, { id: 'shared' });

    const later = await PoServerScope.open('session', workspace);

    expect(later.lookup(runtime.name)).toEqual({ id: 'shared' });
    await global.dispose();
  });

  it('publishes a binding once into a scope that opens while the bind is in flight', async () => {
    const { global, workspace } = await tree();

    const [late] = await Promise.all([PoServerScope.open('session', workspace), global.bind(runtime, { id: 'raced' })]);

    expect(late.lookup(runtime.name)).toEqual({ id: 'raced' });
    await global.dispose();
  });

  it('withdraws a binding from every descendant when the providing plugin unloads', async () => {
    const { global, session } = await tree();
    await global.install([
      scopePlugin(
        'runtime-provider',
        async (scope) => {
          await scope.provide(runtime, { id: 'from-plugin' });
        },
        { level: 'host' },
      ),
    ]);
    expect(session.lookup(runtime.name)).toEqual({ id: 'from-plugin' });

    await global.uninstall(['runtime-provider']);

    expect(session.resolve(runtime)).toBeUndefined();
    expect(session.lookup(runtime.name)).toBeUndefined();
    await global.bind(runtime, { id: 'rebound' });
    expect(session.lookup(runtime.name)).toEqual({ id: 'rebound' });
    await global.dispose();
  });

  it('rejects a binding outside its contract level, a duplicate binding, and an inverted tree', async () => {
    const { global, session } = await tree();
    await global.bind(runtime, { id: 'first' });

    await expect(session.bind(runtime, { id: 'shadow' })).rejects.toThrow(
      "Contract 'test/runtime' belongs to the host scope and cannot be provided from the session scope.",
    );
    await expect(global.bind(runtime, { id: 'second' })).rejects.toThrow(
      "Contract 'test/runtime' is already provided in this host scope.",
    );
    await expect(PoServerScope.open('workspace', session)).rejects.toThrow(
      'A workspace scope cannot open below a session scope.',
    );
    await expect(PoServerScope.open('host', global)).rejects.toThrow('A host scope cannot open below a host scope.');
    await global.dispose();
  });

  it('bubbles emit to ancestors, broadcasts to descendants, and isolates siblings', async () => {
    const { global, workspace, session } = await tree();
    const sibling = await PoServerScope.open('session', workspace);
    const seen: string[] = [];
    for (const [label, scope] of Object.entries({ global, workspace, session, sibling }))
      scope.on(ping, (value) => void seen.push(`${label}:${value}`));

    session.emit(ping, 'up');
    expect(seen).toEqual(['session:up', 'workspace:up', 'global:up']);

    seen.length = 0;
    workspace.broadcast(ping, 'down');
    expect(seen.sort()).toEqual(['session:down', 'sibling:down', 'workspace:down']);
    await global.dispose();
  });

  it('delivers scope events independently of an expired publisher request', async () => {
    const { global, session } = await tree();
    const provider = makeGenerationGate();
    const seen: string[] = [];
    session.on(ping, (value) => provider.request('background', () => void seen.push(value)));
    const lease = makeGenerationGate().admitRequest()!;
    const delivery = lease.run(async () => {
      await Promise.resolve();
      session.emit(ping, 'up');
      global.broadcast(ping, 'down');
    });
    lease.release();
    await delivery;
    await global.dispose();
    expect(seen).toEqual(['up', 'down']);
  });

  it('keeps delivering past a throwing listener and logs the failure instead of throwing at the emitter', async () => {
    const { global, session } = await tree();
    const reached = vi.fn();
    session.on(ping, () => {
      throw new Error('session listener failed');
    });
    global.on(ping, reached);

    expect(() => session.emit(ping, 'up')).not.toThrow();
    expect(reached).toHaveBeenCalledWith('up');
    await global.dispose();
  });

  it('disposes descendants with their parent and leaves the parent when a child closes', async () => {
    const { global, workspace, session } = await tree();
    const other = await PoServerScope.open('workspace', global);

    await session.dispose();
    expect(workspace.disposed).toBe(false);

    await global.dispose();
    expect([global, workspace, other].map((scope) => scope.disposed)).toEqual([true, true, true]);
    await expect(PoServerScope.open('workspace', global)).rejects.toThrow('The host scope is disposed.');
  });

  it('finishes the parent teardown when a child dispose rejects, then reports the failure', async () => {
    const { global, workspace, session } = await tree();
    const unwound: string[] = [];
    const unwinds = (name: string, level: 'host' | 'workspace') =>
      scopePlugin(name, () => () => void unwound.push(name), { level });
    await workspace.install([unwinds('workspace-package', 'workspace')]);
    await global.install([unwinds('host-package', 'host')]);
    const real = session.dispose.bind(session);
    vi.spyOn(session, 'dispose').mockImplementation(async () => {
      await real();
      throw new Error('child broke');
    });

    await expect(global.dispose()).rejects.toThrow('child broke');
    expect(unwound).toEqual(['workspace-package', 'host-package']);
  });

  it('installs packages that inject an outer level binding and unwinds them with the scope', async () => {
    const { global, workspace, session } = await tree();
    await global.bind(runtime, { id: 'global-runtime' });
    const host = createPoServerHost({
      scope: 'session',
      context: { scope: 'session', sessionId: 'session-1', cwd: '/repo', onNotice: () => undefined },
    });
    const injected: unknown[] = [];
    const reader = scopePlugin(
      'reads-runtime',
      (scope) => {
        injected.push(scope.resolve(runtime));
        return () => void injected.push('disposed');
      },
      { inject: [runtime] },
    );

    await session.serve({ host, platform: createNodePlatform() });
    expect(await session.install([reader])).toEqual(['reads-runtime']);
    expect(injected).toEqual([{ id: 'global-runtime' }]);
    expect(session.service().level).toBe('session');
    expect(session.resolve(PO_PROTOCOL_CONTRACT)?.createServer).toBeTypeOf('function');
    await expect(workspace.serve({ host, platform: createNodePlatform() })).rejects.toThrow(
      'A session host cannot serve a workspace scope.',
    );

    await session.dispose();
    expect(injected).toEqual([{ id: 'global-runtime' }, 'disposed']);
    expect(workspace.disposed).toBe(false);
    host.dispose();
    await global.dispose();
  });
});

it('derives federation operations only from a mounted parsed contract and fails closed without it', async () => {
  const { global, workspace } = await tree();
  const host = createPoServerHost({
    scope: 'workspace',
    context: { scope: 'workspace', workspaceId: 'w', workspaceRoot: '/repo', onNotice: () => {} },
  });
  await workspace.serve({ host, platform: createNodePlatform() });
  const mount = host.registerApi({
    basePath: 'calendar',
    start: () => ({ fetch: () => Response.json({}), close: () => {} }),
  });
  const declaration = {
    packageName: 'calendar',
    entry: './index.ts',
    module: '/calendar.mjs',
    scopes: ['workspace' as const],
    owners: [],
    required: false,
  };
  const plugin = scopePlugin('calendar', () => undefined, { level: 'workspace' });
  await workspace.install([{ declaration, plugin }]);
  expect(workspace.apiOperation('calendar', 'GET', '/events/one')).toBeUndefined();
  await workspace.uninstall(['calendar']);
  const contract = {
    version: 1 as const,
    http: [
      {
        id: 'calendar.workspace.get',
        scope: 'workspace' as const,
        basePath: 'calendar',
        method: 'GET' as const,
        path: '/events/:id',
        description: 'Get event',
        authentication: 'owner' as const,
        responses: { '200': { description: 'Event' } },
      },
    ],
    sockets: [],
    dynamic: [],
  };
  await workspace.install([{ declaration: { ...declaration, apiContract: contract }, plugin }]);
  expect(workspace.apiOperation('calendar', 'GET', '/events/one')).toBe('calendar.workspace.get');
  expect(workspace.apiOperation('calendar', 'POST', '/events/one')).toBeUndefined();
  expect(workspace.apiOperation('calendar', 'GET', '/unknown')).toBeUndefined();
  mount.dispose();
  expect(workspace.apiOperation('calendar', 'GET', '/events/one')).toBeUndefined();
  await global.dispose();
  host.dispose();
});

describe('PoServerScope.withdrawnBy', () => {
  /** A host package that binds `runtime`, as a reload would load it again: same name, a new build. */
  const provider = () =>
    scopePlugin(
      'provider',
      async (scope) => {
        await scope.provide(runtime, { id: 'runtime' });
      },
      { level: 'host' },
    );
  const consumer = (name: string, inject: readonly (typeof runtime)[]) =>
    scopePlugin(name, () => undefined, { inject });

  it('names only what a replaced package withdraws, following shared restarts, and which sessions inject it', async () => {
    const { global, workspace, session: usesRuntime } = await tree();
    const usesInventory = await PoServerScope.open('session', workspace);
    const unrelated = await PoServerScope.open('session', workspace);
    try {
      const current = provider();
      await global.install([current]);
      // A workspace package that injects the host contract restarts with it, and withdraws what it binds.
      const relay = scopePlugin(
        'relay',
        async (scope) => {
          await scope.provide(inventory, { id: 'inventory' });
        },
        { level: 'workspace', inject: [runtime] },
      );
      await workspace.install([relay]);
      await usesRuntime.install([consumer('uses-runtime', [runtime])]);
      await usesInventory.install([consumer('uses-inventory', [inventory])]);
      await unrelated.install([consumer('unrelated', [])]);

      expect(global.withdrawnBy([current])).toEqual(new Set());
      const swapped = global.withdrawnBy([provider()]);
      expect(swapped).toEqual(new Set([runtime.name, inventory.name]));
      expect([usesRuntime, usesInventory, unrelated].map((scope) => scope.injectsAny(swapped))).toEqual([
        true,
        true,
        false,
      ]);

      const relayOnly = workspace.withdrawnBy([{ ...relay }]);
      expect(relayOnly).toEqual(new Set([inventory.name]));
      expect([usesRuntime, usesInventory].map((scope) => scope.injectsAny(relayOnly))).toEqual([false, true]);

      // An explicit reload that no longer declares the provider removes it.
      expect(global.withdrawnBy([], new Set())).toEqual(new Set([runtime.name, inventory.name]));
      expect(global.withdrawnBy([], new Set(['provider']))).toEqual(new Set());
    } finally {
      await global.dispose();
    }
  });

  it('isolates sibling workspaces sharing a package name while keeping host-wide dependency propagation', async () => {
    const { global, workspace: wsOne, session: sessionOne } = await tree();
    const wsTwo = await PoServerScope.open('workspace', global);
    const sessionTwo = await PoServerScope.open('session', wsTwo);
    const wsOneService = defineServiceContract<{ id: string }>('test/ws-one-only', { scope: 'workspace' });
    const wsTwoService = defineServiceContract<{ id: string }>('test/ws-two-only', { scope: 'workspace' });
    try {
      await global.install([provider()]);
      const sameNameOne = () =>
        scopePlugin(
          'shared-pkg',
          async (scope) => {
            await scope.provide(wsOneService, { id: 'one' });
          },
          { level: 'workspace', inject: [runtime] },
        );
      const sameNameTwo = () =>
        scopePlugin(
          'shared-pkg',
          async (scope) => {
            await scope.provide(wsTwoService, { id: 'two' });
          },
          { level: 'workspace', inject: [runtime] },
        );
      await wsOne.install([sameNameOne()]);
      await wsTwo.install([sameNameTwo()]);
      await sessionOne.install([consumer('session-one', [wsOneService])]);
      await sessionTwo.install([consumer('session-two', [wsTwoService])]);

      // Replacing shared-pkg in wsOne withdraws only wsOne's binding, not wsTwo's.
      const wsOneWithdrawn = wsOne.withdrawnBy([sameNameOne()]);
      expect(wsOneWithdrawn).toEqual(new Set([wsOneService.name]));
      expect(sessionOne.injectsAny(wsOneWithdrawn)).toBe(true);
      expect(sessionTwo.injectsAny(wsOneWithdrawn)).toBe(false);

      // Replacing the host provider withdraws the host contract and both dependent workspace bindings.
      const hostWithdrawn = global.withdrawnBy([provider()]);
      expect(hostWithdrawn).toEqual(new Set([runtime.name, wsOneService.name, wsTwoService.name]));
      expect(sessionOne.injectsAny(hostWithdrawn)).toBe(true);
      expect(sessionTwo.injectsAny(hostWithdrawn)).toBe(true);
    } finally {
      await global.dispose();
    }
  });
});

describe('session scope events, queries and service follow', () => {
  const resume = defineServerQuery<{ sessionId: string }, string>('test/resume');
  const lifecycle = defineServiceContract<{ id: string }>('test/session-service', { scope: 'session' });

  it('routes on/emit/broadcast, answers ask from the nearest scope, and follows a service as it comes and goes', async () => {
    const { global, workspace, session } = await tree();
    try {
      const heard: string[] = [];
      const stopSession = session.on(ping, (value) => void heard.push(`session:${value}`));
      workspace.on(ping, (value) => void heard.push(`workspace:${value}`));
      session.emit(ping, 'up');
      workspace.broadcast(ping, 'down');
      stopSession();
      session.emit(ping, 'after');
      expect(heard.slice(0, 2)).toEqual(['session:up', 'workspace:up']);
      expect(heard.slice(2, 4).sort()).toEqual(['session:down', 'workspace:down']);
      expect(heard.slice(4)).toEqual(['workspace:after']);

      expect(session.ask(resume, { sessionId: 's' })).toBeUndefined();
      const stopOuter = global.answer(resume, ({ sessionId }) => `host:${sessionId}`);
      const stopInner = session.answer(resume, ({ sessionId }) => (sessionId === 'pass' ? undefined : 'session'));
      expect(session.ask(resume, { sessionId: 's' })).toBe('session');
      expect(session.ask(resume, { sessionId: 'pass' })).toBe('host:pass');
      expect(workspace.ask(resume, { sessionId: 's' })).toBe('host:s');
      stopInner();
      expect(session.ask(resume, { sessionId: 's' })).toBe('host:s');
      stopOuter();
      expect(session.ask(resume, { sessionId: 's' })).toBeUndefined();

      const watched = vi.fn();
      const unwatch = session.watch(lifecycle.name, watched);
      const followed: string[] = [];
      const unfollow = session.follow(lifecycle, (value) => {
        followed.push(`attach:${value.id}`);
        return () => void followed.push(`detach:${value.id}`);
      });
      const release = await session.bind(lifecycle, { id: 'one' });
      expect(followed).toEqual(['attach:one']);
      expect(watched).toHaveBeenCalled();
      watched.mockClear();
      await release();
      expect(followed).toEqual(['attach:one', 'detach:one']);
      expect(watched).toHaveBeenCalled();
      unwatch();
      watched.mockClear();
      const releaseTwo = await session.bind(lifecycle, { id: 'two' });
      expect(followed).toEqual(['attach:one', 'detach:one', 'attach:two']);
      expect(watched).not.toHaveBeenCalled();
      unfollow();
      expect(followed).toEqual(['attach:one', 'detach:one', 'attach:two', 'detach:two']);
      await releaseTwo();
      expect(followed).toHaveLength(4);
    } finally {
      await global.dispose();
    }
  });
});
