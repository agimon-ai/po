import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  WEB_SECURITY_CRYPTO_SERVICE,
  WebSecurityCrypto,
  type WebSecurityCryptoService,
} from '@agimon-ai/po-web-security/deviceProof';
import { Context, Effect, Option } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { PO_MODULE_LOADER_CONTRACT, PO_VAULT_KEY_FILES_CONTRACT } from '../../../src/exports/serverPlugin';
import { defineRoot } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import {
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
} from '../../../src/schemas/hostServiceContracts';
import { PO_HOST_SERVICES_CONTRACT } from '../../../src/schemas/hostServices';
import type { PoServerHostService } from '../../../src/schemas/serverPlugin';
import { defineServiceContract, type PoServerScopeService } from '../../../src/schemas/serverScope';
import { PO_TRANSACTION_FACTORY_CONTRACT } from '../../../src/schemas/serverTransaction';
import { loadServerPackages } from '../../../src/server/serverPackages';
import { PoServerScope } from '../../../src/server/serverScope';
import { isProtectedServiceName, withoutScopeGrants } from '../../../src/server/serverScopeAccess';
import { guardHostCapability } from '../../../src/server/serverScopeAccessHost';
import { createHostMediaReleaseStore } from '../../../src/services/hostMediaRelease';
import { createHostServicesRegistry } from '../../../src/services/hostServices';
import { createPoServerHost } from '../../../src/services/serverHost';
import { scopePlugin } from '../../support/effectPlugin';

const vault = '@agimon-ai/po-vault';
const environment = '@agimon-ai/po-environment';
const mcp = '@agimon-ai/po-mcp';
const profile = '@agimon-ai/po-profile';
const raw = defineServiceContract<object>('po/vault', { scope: 'host' });
const admin = defineServiceContract<object>('po/environment-mcp-admin', { scope: 'host' });
const broker = defineServiceContract<object>('po/vault-broker', { scope: 'host' });

it('projects nested host members once per grant and fences saved and unread members', () => {
  let active = true;
  const grants = new WeakSet<object>();
  const read = vi.fn(() => 42);
  const lookup = vi.fn(() => read);
  const nested = {
    get read() {
      return lookup();
    },
  };
  const raw = { nested, unused: nested };
  const first = guardHostCapability(raw, () => active, grants) as typeof raw;
  const second = guardHostCapability(raw, () => true, grants) as typeof raw;
  expect(Object.keys(first)).toEqual(['nested', 'unused']);
  expect(lookup).not.toHaveBeenCalled();
  const saved = first.nested.read;
  expect(first.nested.read).toBe(saved);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(grants.has(saved)).toBe(true);
  active = false;
  expect(() => first.unused).toThrow('expired');
  expect(saved).toThrow('expired');
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(second.nested.read).not.toBe(saved);
  expect(second.nested.read()).toBe(42);
});

describe('package capability boundaries', () => {
  it('exposes the snapshot identity through direct and mounting views without collecting a snapshot', async () => {
    const scope = await PoServerScope.open('host');
    try {
      const expected = scope.snapshot().scope.id;
      const snapshot = vi.spyOn(scope, 'snapshot');
      expect(scope.service().id).toBe(expected);
      let mountedId: string | undefined;
      await scope.install([
        scopePlugin(
          'identity-reader',
          (candidate) => {
            mountedId = candidate.id;
          },
          { level: 'host' },
        ),
      ]);
      expect(mountedId).toBe(expected);
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      await scope.dispose();
    }
  });

  it('fences injected host methods, nested grants and deferred worker starts on retirement', async () => {
    const scope = await PoServerScope.open('host');
    const read = vi.fn(() => 'text');
    let finish!: (text: string) => void;
    const pendingRead = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const postMessage = vi.fn();
    const start = vi.fn(() => Effect.sync(() => ({ postMessage })));
    let view!: PoServerScopeService;
    try {
      await scope.bind(PO_HOST_RUNTIME_CONTRACT, {
        kind: 'node',
        privateDocuments: { read, readAsync: () => pendingRead, replace: () => true, remove: () => true },
      });
      await scope.bind(PO_WORKER_THREADS_CONTRACT, { start });
      await scope.install([
        scopePlugin(
          'consumer',
          (candidate) => {
            view = candidate;
          },
          {
            level: 'host',
            inject: [PO_HOST_RUNTIME_CONTRACT, PO_WORKER_THREADS_CONTRACT],
          },
        ),
      ]);
      const runtime = view.resolve(PO_HOST_RUNTIME_CONTRACT)!;
      const documents = runtime.privateDocuments!;
      const detached = documents.read;
      expect(detached('file')).toBe('text');
      const workers = view.resolve(PO_WORKER_THREADS_CONTRACT)!;
      const options = { module: new URL('file:///worker'), onMessage: vi.fn(), onError: vi.fn(), onExit: vi.fn() };
      const launch = workers.start(options);
      const worker = await Effect.runPromise(Effect.scoped(launch));
      for (const value of [runtime, documents, { detached }, workers.start, launch, worker.postMessage])
        await expect(view.provide({ name: 'test/leak', scope: 'host' }, value)).rejects.toThrow('alias');
      const pending = documents.readAsync('file');
      await scope.uninstall(['consumer']);
      expect(() => detached('file')).toThrow('expired');
      expect(read).toHaveBeenCalledTimes(1);
      expect(() => worker.postMessage(null)).toThrow('expired');
      expect(postMessage).not.toHaveBeenCalled();
      for (const effect of [launch, workers.start(options)])
        await expect(Effect.runPromise(Effect.scoped(effect))).rejects.toThrow('expired');
      expect(start).toHaveBeenCalledTimes(1);
      finish('text');
      await expect(pending).rejects.toThrow('expired');
    } finally {
      await scope.dispose();
    }
  });

  it.each(['po/host-media-release', 'po/desktop-revocation'])(
    'requires a declared, source-attested Voice injection for %s before and after publication',
    async (id) => {
      const scope = await PoServerScope.open('host');
      const name = '@agimon-ai/po-voice';
      let resolve!: (value: number) => void;
      const pending = new Promise<number>((done) => {
        resolve = done;
      });
      const service = Object.assign(id === 'po/host-media-release' ? createHostMediaReleaseStore() : {}, {
        read: () => 42,
        wait: () => pending,
      });
      const tag = defineServiceContract<typeof service>(id, { scope: 'host' });
      const entry = {
        packageName: name,
        module: '/voice/server.mjs',
        entry: './server.ts',
        url: 'file:///voice/server.mjs',
        scopes: ['host'] as const,
        owners: [{ preset: 'test', layer: 'default' }],
        required: true,
      };
      const pin = { module: entry.module, url: entry.url };
      const load = async (plugin: ReturnType<typeof scopePlugin>, entries = [entry]) =>
        (
          await loadServerPackages('host', {
            entries,
            preset: 'test',
            activeLayers: [],
            trustedParticipantSources: new Map([[name, pin]]),
            importer: async () => ({ default: plugin }),
          })
        ).packages;
      let view!: PoServerScopeService;
      const denied = vi.fn();
      const check = async (candidate: PoServerScopeService, allowed: boolean) => {
        await expect(candidate.provide(tag, service)).rejects.toThrow('Unauthorized');
        const grant = candidate.resolve(tag);
        if (!allowed) {
          expect(grant).toBeUndefined();
          candidate.follow(tag, denied);
          candidate.followLeased?.(tag, denied);
          candidate.followDeferredDestructive?.(tag, denied);
          return;
        }
        expect(grant).not.toBe(service);
        expect(grant!.read()).toBe(42);
        expect(candidate.resolve({ name: 'po/plugin-vault', scope: 'host' })).toBeUndefined();
        for (const value of [grant, grant!.read, { read: grant!.read }])
          await expect(candidate.provide({ name: 'test/leak', scope: 'host' }, value)).rejects.toThrow('alias');
      };
      const root = (allowed: boolean) =>
        scopePlugin(
          name,
          async (candidate) => {
            view = candidate;
            await check(candidate, allowed);
          },
          { level: 'host', inject: allowed ? [tag] : [] },
        );
      try {
        await scope.bind(tag, service);
        expect(scope.lookup(id)).toBeUndefined();
        expect(Context.getOption(withoutScopeGrants(Context.make(tag, service)), tag)._tag).toBe('None');
        const unauthorized = vi.fn();
        for (const caller of [name, '@agimon-ai/po-computer-use'])
          await scope.install([scopePlugin(caller, unauthorized, { level: 'host', inject: [tag] })], {
            onNotice: vi.fn(),
          });
        expect(unauthorized).not.toHaveBeenCalled();
        await scope.install(await load(root(false)));
        await check(view, false);
        expect(denied).not.toHaveBeenCalled();
        await scope.uninstall([name]);
        const plugin = root(true);
        const [admitted] = await load(plugin);
        for (const candidate of [
          { ...admitted!, declaration: { ...admitted!.declaration } },
          { ...admitted!, plugin: { ...plugin } },
          ...(await load(plugin, [{ ...entry, module: '/other' }])),
          ...(await load(plugin, [{ ...entry, url: 'file:///other' }])),
          ...(await load(plugin, [entry, { ...entry }])),
        ])
          await expect(scope.install([candidate])).rejects.toThrow('Unauthorized injection');
        await scope.install([admitted!]);
        await check(view, true);
        const onPackageFailed = vi.fn();
        await scope.install([{ ...admitted!, declaration: { ...admitted!.declaration } }], { onPackageFailed });
        expect(onPackageFailed).toHaveBeenCalledWith({
          packageName: name,
          previous: 'restored',
          reason: 'Unauthorized injection of ' + id,
        });
        const { read, wait } = view.resolve(tag)!;
        const result = wait();
        await scope.uninstall([name]);
        expect(read).toThrow('expired');
        resolve(1);
        await expect(result).rejects.toThrow('expired');
        const { url: _url, ...declaration } = entry;
        scope.admitStaticParticipant(declaration, plugin);
        await scope.install([{ declaration, plugin }]);
        await check(view, true);
      } finally {
        await scope.dispose();
      }
    },
  );

  it('projects injected media only for the served session and never grants transaction authority', async () => {
    const host = await PoServerScope.open('host');
    const workspace = await PoServerScope.open('workspace', host);
    const session = await PoServerScope.open('session', workspace);
    const router = createPoServerHost({
      scope: 'session',
      context: { scope: 'session', sessionId: 's', cwd: '/repo', onNotice: () => {} },
    });
    const service = {
      blocked: createHostMediaReleaseStore().blocked,
      status: (sessionId: string) => sessionId,
      require: (input: { sessionId: string; desktopTarget: { sessionId: string } }) => input.desktopTarget.sessionId,
      begin: ({ sessionId }: { sessionId: string }) => sessionId,
    };
    const tag = defineServiceContract<typeof service>('po/host-media-release', { scope: 'host' });
    const name = '@agimon-ai/po-voice';
    const declaration = {
      packageName: name,
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'] as const,
      required: true,
      owners: [],
    };
    let grant!: typeof service;
    const plugin = defineEffectServerPlugin({
      name,
      session: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              grant = yield* tag;
              expect((yield* Effect.serviceOption(PO_TRANSACTION_FACTORY_CONTRACT))._tag).toBe('None');
            }),
            { inject: [tag] },
          ),
        ],
        contributions: {},
      },
    });
    try {
      await host.bind(tag, service);
      await session.serve({ host: router, platform: createNodePlatform() });
      session.admitStaticParticipant(declaration, plugin);
      await session.install([{ declaration, plugin }]);
      expect(grant).not.toBe(service);
      expect(grant.status('s')).toBe('s');
      expect(grant.begin({ sessionId: 's' })).toBe('s');
      expect(grant.require({ sessionId: 's', desktopTarget: { sessionId: 's' } })).toBe('s');
      expect(() => grant.require({ sessionId: 's', desktopTarget: { sessionId: 'other' } })).toThrow(
        'Unauthorized media session',
      );
      expect(() => grant.status('other')).toThrow('Unauthorized media session');
      expect(() => grant.begin({ sessionId: 'other' })).toThrow('Unauthorized media session');
    } finally {
      await host.dispose();
      router.dispose();
    }
  });

  it.each(['po/plugin-vault', 'po/plugin-environment-vault'])(
    'binds %s to an exact import and revokes on same-object downgrade',
    async (id) => {
      const scope = await PoServerScope.open('host');
      const name = '@example/po-plugin';
      const entry = {
        packageName: name,
        module: '/approved/server.mjs',
        entry: './source.ts',
        url: 'file:///approved/server.mjs',
        origin: 'po' as const,
        scopes: ['host'] as const,
        owners: [{ preset: 'test', layer: 'default' }],
        required: true,
      };
      const pin = { module: entry.module, url: entry.url };
      let view!: PoServerScopeService;
      const plugin = scopePlugin(
        name,
        (scope) => {
          view = scope;
        },
        { level: 'host' },
      );
      const locked = { get: () => 123 };
      const factory = {
        forCaller: (caller: string, _active: unknown, _own: unknown, context: unknown) => ({
          caller,
          context,
          ...locked,
          withLock: (_key: string, cb: (signal: AbortSignal, value: typeof locked) => typeof locked) =>
            cb(new AbortController().signal, locked),
        }),
      };
      const contract = defineServiceContract<typeof factory>(id, { scope: 'host' });
      const service = defineServiceContract<ReturnType<typeof factory.forCaller>>(id, { scope: 'host' });
      const load = async (source = entry, imported = plugin, entries = [source]) =>
        loadServerPackages('host', {
          entries,
          preset: 'test',
          activeLayers: [],
          trustedStorageSources: new Map([[name, pin]]),
          importer: async () => ({ default: imported }),
        });
      try {
        const withdraw = await scope.bind(contract, factory);
        const denied = vi.fn();
        await scope.install([scopePlugin('bad', denied, { level: 'host', inject: [service] })]);
        expect(denied).not.toHaveBeenCalled();
        for (const source of [
          { ...entry, module: '/other/module' },
          { ...entry, url: 'file:///other/server.mjs' },
        ]) {
          await scope.install((await load(source)).packages);
          Object.assign(view.owner, { origin: 'po', trustedStorage: true });
          view.follow(service, denied);
          expect(denied).not.toHaveBeenCalled();
          await expect(view.provide(contract, factory)).rejects.toThrow('Unauthorized');
          expect(view.resolve(service)).toBeUndefined();
        }
        await expect(load(entry, scopePlugin('impostor'))).rejects.toThrow('identity mismatch');
        await expect(load({ ...entry, packageName: vault })).rejects.toThrow('Unverified');
        const duplicate = await load(entry, plugin, [entry, { ...entry }]);
        await scope.install([duplicate.packages[0]!]);
        expect(view.resolve(service)).toBeUndefined();
        const loaded = await load();
        await scope.install(loaded.packages);
        const grant = view.resolve(service)!;
        expect(grant.caller).toBe(name);
        expect(grant.context).toEqual({ level: 'host' });
        expect(grant).not.toHaveProperty('forCaller');
        const get = grant.get;
        expect(get()).toBe(123);
        const lease = grant.withLock('key', (_, value) => value);
        expect(lease.get()).toBe(123);
        for (const handle of [grant, get, { nested: grant }, lease, lease.get])
          await expect(view.provide({ name: 'test/leak', scope: 'host' }, handle)).rejects.toThrow('alias');
        await withdraw();
        expect(view.resolve(service)).toBeUndefined();
        expect(get).toThrow('expired');
        expect(lease.get).toThrow('expired');
        await scope.bind(contract, factory);
        expect(get).toThrow('expired');
        const second = view.resolve(service)!;
        expect(second.get()).toBe(123);
        await scope.install([{ plugin, declaration: { ...loaded.packages[0]!.declaration } }]);
        expect(second.get).toThrow('expired');
        expect(view.resolve(service)).toBeUndefined();
        await scope.install([
          {
            plugin: scopePlugin(
              name,
              (scope) => {
                view = scope;
              },
              { level: 'host' },
            ),
            declaration: loaded.packages[0]!.declaration,
          },
        ]);
        expect(view.resolve(service)).toBeUndefined();
      } finally {
        await scope.dispose();
      }
    },
  );

  it('guards broker storage methods and lock callbacks even after withdrawal', async () => {
    const host = await PoServerScope.open('host');
    const locked = { get: () => 123 };
    const storage = {
      ...locked,
      withLock: (_key: string, cb: (signal: AbortSignal, value: typeof locked) => unknown) =>
        cb(new AbortController().signal, locked),
    };
    const service = { pluginStorage: () => storage };
    let view!: PoServerScopeService;
    try {
      const withdraw = await host.bind(broker, service);
      await host.install([
        scopePlugin(
          environment,
          (scope) => {
            view = scope;
          },
          { level: 'host' },
        ),
      ]);
      const grant = view.resolve(broker) as typeof service;
      const handle = grant.pluginStorage();
      const lease = handle.withLock('key', (_, lease) => lease) as typeof locked;
      for (const value of [grant.pluginStorage, handle, handle.get, lease, lease.get])
        await expect(view.provide({ name: 'test/leak', scope: 'host' }, value)).rejects.toThrow('alias');
      expect(lease.get()).toBe(123);
      await withdraw();
      expect(handle.get).toThrow('expired');
      expect(lease.get).toThrow('expired');
    } finally {
      await host.dispose();
    }
  });
  it.each([
    ['po/vault', 'host', vault, vault],
    ['po/vault-account', 'host', vault, vault],
    ['po/vault-broker', 'host', vault, environment],
    ['po/environment-catalog', 'host', environment, environment],
    ['po/environment-profile', 'session', environment, profile],
    ['po/environment-mcp', 'session', environment, mcp],
    ['po/environment-mcp-admin', 'host', environment, mcp],
  ] as const)(
    'restricts %s across registration, lookup, follow and injection',
    async (name, level, provider, consumer) => {
      const scope = await PoServerScope.open(level);
      const contract = defineServiceContract<object>(name, { scope: level });
      const secret = { get: () => 123 };
      const denied = vi.fn();
      const allowed = vi.fn();
      let outsider!: PoServerScopeService;
      let reader!: PoServerScopeService;
      try {
        await scope.install([
          scopePlugin(
            'other',
            (view) => {
              outsider = view;
            },
            { level },
          ),
        ]);
        Object.assign(outsider.owner, { kind: 'host', packageName: provider });
        await expect(outsider.provide(contract, secret)).rejects.toThrow('Unauthorized');
        outsider.follow({ name, scope: level }, denied);
        await scope.install([
          scopePlugin(
            provider,
            async (view) => {
              reader = view;
              await view.provide(contract, secret);
            },
            { level },
          ),
        ]);
        expect(scope.resolve(contract)).toBe(secret);
        expect(outsider.resolve({ name, scope: level })).toBeUndefined();
        await scope.install([
          scopePlugin('bad', denied, { level, inject: [defineServiceContract(name, { scope: level })] }),
        ]);
        expect(denied).not.toHaveBeenCalled();
        if (provider !== consumer)
          await scope.install([
            scopePlugin(
              consumer,
              (view) => {
                reader = view;
              },
              { level, inject: [contract] },
            ),
          ]);
        const cached = reader.resolve(contract) as typeof secret;
        const get = cached.get;
        expect(get()).toBe(123);
        await expect(reader.provide({ name: 'test/reexport', scope: level }, cached)).rejects.toThrow('alias');
        reader.follow(contract, allowed);
        expect(allowed).toHaveBeenCalledWith(cached);
        expect(reader.resolve({ name, scope: level === 'host' ? 'session' : 'host' })).toBeUndefined();
        await scope.uninstall([consumer]);
        expect(reader.resolve(contract)).toBeUndefined();
        expect(get).toThrow('expired');
      } finally {
        await scope.dispose();
      }
    },
  );

  it.each([
    ['use', 'during authorization'],
    ['use', 'before dispatch'],
    ['refresh', 'during authorization'],
    ['refresh', 'before dispatch'],
  ] as const)('fences broker %s %s across rebind', async (method, phase) => {
    const host = await PoServerScope.open('host');
    let reader!: PoServerScopeService;
    let rebind!: () => Promise<void>;
    const authorized = vi.fn();
    async function operation(authorize: () => Promise<void>, dispatch: (value: string) => string) {
      await authorize();
      authorized();
      if (phase === 'before dispatch') await rebind();
      return dispatch('fixture');
    }
    const service = {
      credential: async () => ({ use: operation, refresh: operation }),
      stageCredential: async (_address: object, authorize: () => Promise<void>) => ({ publish: authorize }),
    };
    const contract = defineServiceContract<typeof service>('po/vault-broker', { scope: 'host' });
    try {
      await host.install([
        scopePlugin(
          environment,
          (view) => {
            reader = view;
          },
          { level: 'host' },
        ),
      ]);
      const withdraw = await host.bind(contract, service);
      rebind = async () => {
        await withdraw();
        await host.bind(contract, service);
      };
      const use = (await reader.resolve(contract)!.credential())[method];
      const stage = await reader.resolve(contract)!.stageCredential({}, async () => undefined);
      const dispatch = vi.fn((value: string) => value);
      const authorize = async () => {
        if (phase === 'during authorization') await rebind();
      };
      await expect(use(authorize, dispatch)).rejects.toThrow('expired');
      expect(authorized).toHaveBeenCalledTimes(phase === 'during authorization' ? 0 : 1);
      expect(() => use(authorize, dispatch)).toThrow('expired');
      expect(dispatch).not.toHaveBeenCalled();
      rebind = async () => undefined;
      const fresh = await reader.resolve(contract)!.credential();
      expect(() => stage.publish()).toThrow('expired');
      await expect(fresh[method](authorize, dispatch)).resolves.toBe('fixture');
    } finally {
      await host.dispose();
    }
  });

  it('lets an expired session remove its own vault registration, and do nothing else with it', async () => {
    const host = await PoServerScope.open('host');
    let reader!: PoServerScopeService;
    const dispose = vi.fn();
    const chain = vi.fn();
    const service = { session: () => ({ chain, dispose }) };
    const contract = defineServiceContract<typeof service>('po/vault-broker', { scope: 'host' });
    try {
      await host.install([scopePlugin(environment, (view) => void (reader = view), { level: 'host' })]);
      const withdraw = await host.bind(contract, service);
      const session = reader.resolve(contract)!.session();
      await withdraw();
      expect(() => session.chain()).toThrow('expired');
      expect(() => (session.dispose as (target: string) => void)('other')).toThrow('expired');
      expect(dispose).not.toHaveBeenCalled();
      session.dispose();
      expect(dispose).toHaveBeenCalledOnce();
      expect(chain).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it('revokes catalog owner stores and nested settings on withdrawal', async () => {
    const host = await PoServerScope.open('host');
    let reader!: PoServerScopeService;
    const service = { ownerStore: () => ({ read: () => 1, settings: { get: () => 2 } }) };
    const contract = defineServiceContract<typeof service>('po/environment-catalog', { scope: 'host' });
    try {
      await host.install([
        scopePlugin(
          environment,
          (view) => {
            reader = view;
          },
          { level: 'host' },
        ),
      ]);
      const withdraw = await reader.provide(contract, service);
      const {
        read,
        settings: { get },
      } = reader.resolve(contract)!.ownerStore();
      expect(read()).toBe(1);
      expect(get()).toBe(2);
      await withdraw();
      expect(read).toThrow('expired');
      expect(get).toThrow('expired');
    } finally {
      await host.dispose();
    }
  });

  it('revokes nested MCP methods and pending reads across a same-object rebind', async () => {
    const scope = await PoServerScope.open('session');
    const service = { secrets: { get: async () => 123 } };
    const contract = defineServiceContract<typeof service>('po/environment-mcp', { scope: 'session' });
    let provider!: PoServerScopeService;
    let consumer!: PoServerScopeService;
    try {
      await scope.install([
        scopePlugin(environment, (view) => {
          provider = view;
        }),
        scopePlugin(mcp, (view) => {
          consumer = view;
        }),
      ]);
      const withdraw = await provider.provide(contract, service);
      const get = consumer.resolve(contract)!.secrets.get;
      const pending = get();
      const closing = withdraw();
      await expect(pending).rejects.toThrow('expired');
      await closing;
      await provider.provide(contract, service);
      expect(get).toThrow('expired');
      await expect(consumer.resolve(contract)!.secrets.get()).resolves.toBe(123);
    } finally {
      await scope.dispose();
    }
  });

  it('rejects aliases and keeps MCP administration out of sessions', async () => {
    const host = await PoServerScope.open('host');
    const workspace = await PoServerScope.open('workspace', host);
    const session = await PoServerScope.open('session', workspace);
    try {
      await host.install([
        scopePlugin(
          environment,
          async (view) => {
            await view.provide(admin, {});
          },
          { level: 'host' },
        ),
      ]);
      const seen: unknown[] = [];
      for (const scope of [workspace, session])
        await scope.install([
          scopePlugin(
            mcp,
            (view) => {
              seen.push(view.resolve(admin));
            },
            { level: scope.level },
          ),
        ]);
      expect(seen).toEqual([{}, undefined]);
      const alias = defineServiceContract<object>('test/free', { scope: 'host' });
      const same = {};
      await host.bind(raw, same);
      await expect(host.bind(alias, same)).rejects.toThrow('alias');
      void Object.assign(alias, { key: raw.name });
      await expect(host.bind(alias, {})).rejects.toThrow('alias');
      await expect(workspace.bind({ name: raw.name, scope: 'workspace' }, {})).rejects.toThrow('Unauthorized');
    } finally {
      await host.dispose();
    }
  });

  it('routes verified plugin vaults using only served session identity', async () => {
    const host = await PoServerScope.open('host');
    const workspace = await PoServerScope.open('workspace', host);
    const session = await PoServerScope.open('session', workspace);
    const missing = await PoServerScope.open('session', workspace);
    const factory = () => ({
      forCaller: (_caller: string, _active: unknown, _own: unknown, context: unknown) => ({ context }),
    });
    const shared = defineServiceContract<{ context: unknown }>('po/plugin-vault', { scope: 'host' });
    const routed = defineServiceContract<{ context: unknown }>('po/plugin-environment-vault', { scope: 'host' });
    try {
      for (const tag of [shared, routed])
        await host.bind(defineServiceContract<ReturnType<typeof factory>>(tag.name, { scope: 'host' }), factory());
      await session.serve({
        platform: createNodePlatform(),
        host: createPoServerHost({
          scope: 'session',
          context: { scope: 'session', sessionId: 's', workspaceId: 'w', cwd: '/repo', onNotice: () => {} },
        }),
      });
      for (const scope of [workspace, missing, session]) {
        const level = scope.level;
        const entry = {
          packageName: 'reader',
          module: '/approved/server.mjs',
          entry: './source.ts',
          url: 'file:///approved/server.mjs',
          origin: 'po' as const,
          scopes: [level],
          owners: [{ preset: 'test', layer: 'default' }],
          required: true,
        };
        let reader!: PoServerScopeService;
        const plugin = scopePlugin(
          'reader',
          (view) => {
            reader = view;
          },
          { level, inject: scope === session ? [routed] : [shared] },
        );
        const loaded = await loadServerPackages(level, {
          entries: [entry],
          preset: 'test',
          activeLayers: [],
          trustedStorageSources: new Map([['reader', entry]]),
          importer: async () => ({ default: plugin }),
        });
        await scope.install(loaded.packages);
        expect(reader.resolve(shared)).toBeDefined();
        const follow = vi.fn();
        reader.follow(routed, follow);
        if (scope === session) {
          expect(reader.resolve(routed)?.context).toEqual({ level: 'session', sessionId: 's', workspaceId: 'w' });
          expect(follow).toHaveBeenCalledWith(reader.resolve(routed));
        } else {
          expect(reader.resolve(routed)).toBeUndefined();
          expect(follow).not.toHaveBeenCalled();
        }
      }
    } finally {
      await missing.dispose();
      await session.dispose();
      await workspace.dispose();
      await host.dispose();
    }
  });

  it('projects environment for each caller, revoking on withdrawal, same-object rebind and uninstall', async () => {
    const scope = await PoServerScope.open('session');
    const selection = defineServiceContract<{ caller: string; active: () => boolean }>('po/environment', {
      scope: 'session',
    });
    const factory = { forCaller: (caller: string, active: () => boolean) => ({ caller, active }) };
    let provider!: PoServerScopeService;
    let observer!: PoServerScopeService;
    const injected: { caller: string; active: () => boolean }[] = [];
    try {
      await scope.install([
        scopePlugin(environment, (view) => {
          provider = view;
        }),
        scopePlugin('observer', (view) => {
          observer = view;
        }),
      ]);
      const contract = defineServiceContract<typeof factory>('po/environment', { scope: 'session' });
      await expect(observer.provide(contract, factory)).rejects.toThrow('Unauthorized');
      const withdraw = await provider.provide(contract, factory);
      const root = defineRoot(
        Effect.gen(function* () {
          injected.push(yield* selection);
        }),
        { inject: [selection] },
      );
      await scope.install([
        defineEffectServerPlugin({ name: 'injected', session: { roots: [root], contributions: {} } }),
      ]);
      expect(injected[0]?.caller).toBe('injected');
      expect(injected[0]).not.toHaveProperty('forCaller');
      const first = observer.resolve(selection)!;
      const follow = vi.fn();
      observer.follow(selection, follow);
      expect(follow).toHaveBeenCalledWith(first);
      expect(first.caller).toBe('observer');
      expect(first.active()).toBe(true);
      await withdraw();
      expect(first.active()).toBe(false);
      expect(injected[0]!.active()).toBe(false);
      await provider.provide(contract, factory);
      const second = observer.resolve(selection)!;
      expect(second.active()).toBe(true);
      expect(first.active()).toBe(false);
      expect(follow).toHaveBeenCalledTimes(2);
      await scope.uninstall(['observer']);
      expect(second.active()).toBe(false);
      expect(observer.resolve(selection)).toBeUndefined();
    } finally {
      await scope.dispose();
    }
  });

  it('attributes indirect offers and activation scope operations to the installed package', async () => {
    const host = await PoServerScope.open('host');
    const workspace = await PoServerScope.open('workspace', host);
    const owner = { scope: 'workspace', context: {} } as PoServerHostService;
    const registry = createHostServicesRegistry({
      identify: () => 'w',
      rank: () => 0,
      onNotice: vi.fn(),
      open: async (_name, metadata) => ({
        scope: host.service(),
        host: owner,
        provide: (contract, value) => host.bind(contract, value, metadata),
        dispose: async () => undefined,
      }),
    });
    try {
      await host.bind(raw, {});
      await host.bind(PO_HOST_SERVICES_CONTRACT, registry);
      let view!: PoServerScopeService;
      await workspace.install([
        scopePlugin(
          'other',
          (scope) => {
            view = scope;
          },
          { level: 'workspace' },
        ),
      ]);
      const offers = view.resolve(PO_HOST_SERVICES_CONTRACT)!;
      expect(() => offers.register(owner, { packageName: vault, activate: vi.fn() })).toThrow('Unauthorized');
      const leaked = vi.fn();
      let activation!: PoServerScopeService;
      offers.register(
        owner,
        {
          packageName: 'other',
          activate: async ({ scope, provide }) => {
            activation = scope;
            scope.follow(raw, leaked);
            await expect(provide(broker, {})).rejects.toThrow('Unauthorized');
            await expect(scope.provide(broker, {})).rejects.toThrow('Unauthorized');
          },
        },
        { owner: { kind: 'package', packageName: vault, origin: 'po' }, contracts: [] },
      );
      await registry.reconcile();
      expect(registry.owner('other')).toBe('w');
      expect(activation.resolve(raw)).toBeUndefined();
      expect(leaked).not.toHaveBeenCalled();
      const session = () => ({ mcp: { get: () => 123 } });
      const withdraw = await host.bind(broker, { session });
      let cached!: typeof session;
      await workspace.install([
        scopePlugin(
          environment,
          (scope) => {
            const services = scope.resolve(PO_HOST_SERVICES_CONTRACT)!;
            return services.register(owner, {
              packageName: environment,
              async activate({ scope: activationView }) {
                const grant = activationView.resolve(broker) as { session: typeof session };
                cached = grant.session;
                await activationView.provide(admin, cached().mcp);
              },
            });
          },
          { level: 'workspace' },
        ),
      ]);
      await registry.reconcile();
      expect(registry.owner(environment)).toBe('w');
      const cachedGet = cached().mcp.get;
      expect(cachedGet()).toBe(123);
      await withdraw();
      await host.bind(broker, { session });
      expect(cachedGet).toThrow('expired');
      expect(cached).toThrow('expired');
      await workspace.uninstall([environment]);
      await registry.reconcile();
      expect(host.resolve(admin)).toBeUndefined();
      await workspace.uninstall(['other']);
      await registry.reconcile();
      expect(registry.owner('other')).toBeUndefined();
      expect(() => offers.register(owner, { packageName: 'other', activate: vi.fn() })).toThrow();
    } finally {
      await registry.close();
      await host.dispose();
    }
  });
  it('forwards createRequire fresh option and revokes module loader grants on retirement', async () => {
    const scope = await PoServerScope.open('host');
    const requireCalls: unknown[][] = [];
    const requireSpy = vi.fn();
    const resolve = vi.fn((specifier: string) => specifier);
    const decode = vi.fn((exports: unknown) => exports);
    const importLocalSpy = vi.fn();
    let view!: PoServerScopeService;
    try {
      await scope.bind(PO_MODULE_LOADER_CONTRACT, {
        resolve,
        isBuiltin: () => false,
        builtinModules: [],
        createRequire: () => (specifier, decodeFn, options) => {
          requireSpy(specifier, options);
          requireCalls.push([specifier, options]);
          return decodeFn({ loaded: specifier, fresh: options?.fresh === true });
        },
        importLocal: async (_url, fn) => {
          importLocalSpy(_url);
          return fn({ ok: true });
        },
      });
      await scope.install([
        scopePlugin(
          'loader-consumer',
          (candidate) => {
            view = candidate;
          },
          { level: 'host', inject: [PO_MODULE_LOADER_CONTRACT] },
        ),
      ]);
      const loader = view.resolve(PO_MODULE_LOADER_CONTRACT)!;
      const requireFn = loader.createRequire(new URL('file:///entry.js'));
      const result = requireFn('./mod.cjs', decode, { fresh: true });
      expect(result).toEqual({ loaded: './mod.cjs', fresh: true });
      expect(requireCalls).toEqual([['./mod.cjs', { fresh: true }]]);
      await scope.uninstall(['loader-consumer']);
      expect(() => requireFn('./mod.cjs', decode, { fresh: true })).toThrow('expired');
      expect(() => loader.resolve('./mod.cjs', new URL('file:///entry.js'))).toThrow('expired');
      expect(() => loader.importLocal(new URL('file:///mod.mjs'), decode)).toThrow('expired');
      expect(requireSpy).toHaveBeenCalledTimes(1);
      expect(resolve).not.toHaveBeenCalled();
      expect(importLocalSpy).not.toHaveBeenCalled();
    } finally {
      await scope.dispose();
    }
  });

  it('restricts PO_VAULT_KEY_FILES_CONTRACT to host bindings and vault consumers and fences methods on retirement', async () => {
    const scope = await PoServerScope.open('host');
    const preparePrivateDirectory = vi.fn(async () => {});
    const readKeyFile = vi.fn(async () => new Uint8Array(32));
    const createKeyFile = vi.fn(async () => {});
    const removeKeyFile = vi.fn(async () => {});
    let vaultView!: PoServerScopeService;
    let otherView!: PoServerScopeService;
    try {
      await scope.bind(PO_VAULT_KEY_FILES_CONTRACT, {
        preparePrivateDirectory,
        readKeyFile,
        createKeyFile,
        removeKeyFile,
      });
      await scope.install([
        scopePlugin(
          vault,
          (candidate) => {
            vaultView = candidate;
          },
          { level: 'host', inject: [PO_VAULT_KEY_FILES_CONTRACT] },
        ),
        scopePlugin(
          'other-consumer',
          () => {
            throw new Error('should not install');
          },
          { level: 'host', inject: [PO_VAULT_KEY_FILES_CONTRACT] },
        ),
        scopePlugin(
          'plain-consumer',
          (candidate) => {
            otherView = candidate;
          },
          { level: 'host' },
        ),
      ]);
      expect(() => otherView.resolve(PO_VAULT_KEY_FILES_CONTRACT)).not.toThrow();
      expect(otherView.resolve(PO_VAULT_KEY_FILES_CONTRACT)).toBeUndefined();
      await expect(
        otherView.provide(PO_VAULT_KEY_FILES_CONTRACT, {
          preparePrivateDirectory,
          readKeyFile,
          createKeyFile,
          removeKeyFile,
        }),
      ).rejects.toThrow('Unauthorized provider');
      const keyFiles = vaultView.resolve(PO_VAULT_KEY_FILES_CONTRACT)!;
      const read = keyFiles.readKeyFile;
      await expect(read('/tmp/vault')).resolves.toHaveLength(32);
      expect(readKeyFile).toHaveBeenCalledTimes(1);
      await scope.uninstall([vault]);
      expect(() => read('/tmp/vault')).toThrow('expired');
      expect(readKeyFile).toHaveBeenCalledTimes(1);
    } finally {
      await scope.dispose();
    }
  });

  it('guards spawnExtendedProcess with no wider access than spawnProcess and fences on retirement', async () => {
    const scope = await PoServerScope.open('host');
    const makeEmitter = () => {
      const handlers = new Map<string, Array<{ fn: (...args: unknown[]) => void; once: boolean }>>();
      const emitter = {
        on(event: string, fn: (...args: unknown[]) => void) {
          const list = handlers.get(event) ?? [];
          list.push({ fn, once: false });
          handlers.set(event, list);
          return this;
        },
        once(event: string, fn: (...args: unknown[]) => void) {
          const list = handlers.get(event) ?? [];
          list.push({ fn, once: true });
          handlers.set(event, list);
          return this;
        },
        off(event: string, fn: (...args: unknown[]) => void) {
          const list = handlers.get(event);
          if (list) {
            handlers.set(
              event,
              list.filter((entry) => entry.fn !== fn),
            );
          }
          return this;
        },
        emit(event: string, ...args: unknown[]) {
          const list = [...(handlers.get(event) ?? [])];
          for (const entry of list) {
            if (entry.once) emitter.off(event, entry.fn);
            entry.fn.apply(emitter, args);
          }
        },
        removeAllListeners: vi.fn(),
      };
      return emitter;
    };

    const basicStdout = { on: vi.fn(), off: vi.fn(), destroy: vi.fn() };
    const basicStderr = { on: vi.fn(), off: vi.fn(), destroy: vi.fn() };
    const basicProc = {
      stdout: basicStdout,
      stderr: basicStderr,
      kill: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      send: vi.fn(),
    };
    const spawnProcess = vi.fn(() => basicProc);

    const rawStdinEmitter = makeEmitter();
    const stdinWrite = vi.fn(() => true);
    const stdinEnd = vi.fn(() => rawStdin);
    const stdinDestroy = vi.fn();
    const rawStdin = { write: stdinWrite, end: stdinEnd, destroy: stdinDestroy, ...rawStdinEmitter };

    const rawStdoutEmitter = makeEmitter();
    const stdoutResume = vi.fn();
    const stdoutDestroy = vi.fn();
    const rawStdout = { resume: stdoutResume, destroy: stdoutDestroy, ...rawStdoutEmitter };

    const rawProcEmitter = makeEmitter();
    let liveConnected = true;
    let liveKilled = false;
    let liveExitCode: number | null = null;
    let liveSignalCode: string | null = null;
    const killSpy = vi.fn(() => {
      liveKilled = true;
      return true;
    });
    const unrefSpy = vi.fn();
    const unrefChannelSpy = vi.fn();
    const disconnectSpy = vi.fn(() => {
      liveConnected = false;
    });
    let pendingSendCallback: ((error: Error | null) => void) | undefined;
    const sendSpy = vi.fn((message: unknown, callback?: (error: Error | null) => void) => {
      if (message === 'backpressure') return false;
      if (message === 'defer' && callback) {
        pendingSendCallback = callback;
        return true;
      }
      if (callback) callback.call(rawExtProc, null);
      return true;
    });
    const rawExtProc = {
      get pid() {
        return 4242;
      },
      get connected() {
        return liveConnected;
      },
      get killed() {
        return liveKilled;
      },
      get exitCode() {
        return liveExitCode;
      },
      get signalCode() {
        return liveSignalCode;
      },
      stdin: rawStdin,
      stdout: rawStdout,
      stderr: null,
      kill: killSpy,
      unref: unrefSpy,
      unrefChannel: unrefChannelSpy,
      disconnect: disconnectSpy,
      send: sendSpy,
      channel: { fd: 3 },
      spawnargs: ['secret'],
      ...rawProcEmitter,
    };
    const spawnExtendedProcess = vi.fn(() => rawExtProc);

    let runtimeView!: PoServerScopeService;
    let deniedView!: PoServerScopeService;
    try {
      await scope.bind(PO_HOST_RUNTIME_CONTRACT, {
        kind: 'node',
        spawnProcess: spawnProcess as never,
        spawnExtendedProcess: spawnExtendedProcess as never,
      });
      await scope.install([
        scopePlugin(
          'runtime-consumer',
          (candidate) => {
            runtimeView = candidate;
          },
          { level: 'host', inject: [PO_HOST_RUNTIME_CONTRACT] },
        ),
        scopePlugin(
          'runtime-denied',
          (candidate) => {
            deniedView = candidate;
          },
          { level: 'host' },
        ),
      ]);

      // Consumers without declared injection cannot access PO_HOST_RUNTIME_CONTRACT.
      expect(deniedView.resolve(PO_HOST_RUNTIME_CONTRACT)).toBeUndefined();

      const runtime = runtimeView.resolve(PO_HOST_RUNTIME_CONTRACT)!;

      // spawnProcess surface must NOT be widened.
      const basic = runtime.spawnProcess!('echo', ['hi']);
      expect(Object.keys(basic).sort()).toEqual(['kill', 'once', 'stderr', 'stdout']);
      expect(Object.keys(basic.stdout)).toEqual(['on']);
      expect(Object.keys(basic.stderr)).toEqual(['on']);

      // spawnExtendedProcess exposes only its contract surface (no raw Node ChildProcess extras).
      const ext = runtime.spawnExtendedProcess!('echo', ['hi'], { env: {}, ipc: true });
      expect(Object.keys(ext).sort()).toEqual([
        'connected',
        'disconnect',
        'exitCode',
        'kill',
        'killed',
        'off',
        'on',
        'once',
        'pid',
        'send',
        'signalCode',
        'stderr',
        'stdin',
        'stdout',
        'unref',
        'unrefChannel',
      ]);
      expect('channel' in ext).toBe(false);
      expect('spawnargs' in ext).toBe(false);
      expect('emit' in ext).toBe(false);
      expect('removeAllListeners' in ext).toBe(false);

      // Null stdio stays null; streams expose only their contract surfaces.
      expect(ext.stderr).toBeNull();
      expect(Object.keys(ext.stdin!).sort()).toEqual(['destroy', 'end', 'off', 'on', 'once', 'write']);
      expect(Object.keys(ext.stdout!).sort()).toEqual(['destroy', 'off', 'on', 'once', 'resume']);

      // Live getters track process state.
      expect(ext.pid).toBe(4242);
      expect(ext.connected).toBe(true);
      expect(ext.killed).toBe(false);
      expect(ext.exitCode).toBeNull();
      expect(ext.signalCode).toBeNull();
      liveExitCode = 0;
      liveSignalCode = 'SIGTERM';
      expect(ext.exitCode).toBe(0);
      expect(ext.signalCode).toBe('SIGTERM');

      // send returns a synchronous boolean (unlike PoIpcWorker's Effect send) and guards callbacks.
      const sendResult = ext.send!({ type: 'ping' });
      expect(sendResult).toBe(true);
      expect(Effect.isEffect(sendResult)).toBe(false);
      expect(ext.send!('backpressure')).toBe(false);

      const syncSendCb = vi.fn(function (this: unknown, err: Error | null) {
        expect(this).not.toBe(rawExtProc);
        expect(err).toBeNull();
      });
      expect(ext.send!({ type: 'ack' }, syncSendCb)).toBe(true);
      expect(syncSendCb).toHaveBeenCalledTimes(1);

      // Rejects non-contract sendHandle arguments so authority is not widened.
      expect(() => ext.send!({ type: 'bad' }, { fd: 9 } as never)).toThrow(TypeError);

      // Pending async send callback is fenced if the consumer retires before delivery.
      const deferredSendCb = vi.fn();
      expect(ext.send!('defer', deferredSendCb)).toBe(true);
      expect(pendingSendCallback).toBeTypeOf('function');

      // unrefChannel, disconnect, and kill update live getters.
      ext.unrefChannel!();
      expect(unrefChannelSpy).toHaveBeenCalledTimes(1);
      ext.disconnect!();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(ext.connected).toBe(false);
      expect(ext.kill('SIGTERM')).toBe(true);
      expect(ext.killed).toBe(true);

      // Fluent return-this returns the guarded handle, never the raw object.
      const onData = vi.fn(function (this: unknown) {
        expect(this).not.toBe(rawStdout);
      });
      expect(ext.stdout!.on('data', onData)).toBe(ext.stdout);
      rawStdoutEmitter.emit('data', new Uint8Array([1]));
      expect(onData).toHaveBeenCalledTimes(1);

      // off(event, originalCallback) unregisters the wrapped listener.
      expect(ext.stdout!.off('data', onData)).toBe(ext.stdout);
      rawStdoutEmitter.emit('data', new Uint8Array([2]));
      expect(onData).toHaveBeenCalledTimes(1);

      // Active listener that stays registered stops firing after retirement.
      const onExit = vi.fn(function (this: unknown) {
        expect(this).not.toBe(rawExtProc);
      });
      expect(ext.on('exit', onExit)).toBe(ext);
      expect(ext.stdin!.end('done')).toBe(ext.stdin);

      // Projected handles and IPC methods cannot be re-exported as ordinary services.
      const alias = defineServiceContract<object>('test/ext-proc-alias', { scope: 'host' });
      await expect(runtimeView.provide(alias, ext)).rejects.toThrow();
      await expect(runtimeView.provide(alias, ext.stdout!)).rejects.toThrow();
      await expect(runtimeView.provide(alias, ext.send!)).rejects.toThrow();
      await expect(runtimeView.provide(alias, ext.disconnect!)).rejects.toThrow();
      await expect(runtimeView.provide(alias, ext.unrefChannel!)).rejects.toThrow();

      const sendCallsBeforeRetire = sendSpy.mock.calls.length;

      // Retirement fences spawning, getters, stream methods, process methods, IPC methods, and callbacks.
      await scope.uninstall(['runtime-consumer']);
      rawProcEmitter.emit('exit', 0, null);
      expect(onExit).not.toHaveBeenCalled();
      pendingSendCallback?.(null);
      expect(deferredSendCb).not.toHaveBeenCalled();
      expect(() => runtime.spawnExtendedProcess!('echo', ['again'], { env: {} })).toThrow('expired');
      expect(spawnExtendedProcess).toHaveBeenCalledTimes(1);
      expect(() => ext.pid).toThrow('expired');
      expect(() => ext.connected).toThrow('expired');
      expect(() => ext.killed).toThrow('expired');
      expect(() => ext.exitCode).toThrow('expired');
      expect(() => ext.signalCode).toThrow('expired');
      expect(() => ext.kill('SIGTERM')).toThrow('expired');
      expect(() => ext.unref!()).toThrow('expired');
      expect(() => ext.unrefChannel!()).toThrow('expired');
      expect(() => ext.disconnect!()).toThrow('expired');
      expect(() => ext.send!({ type: 'after-retire' })).toThrow('expired');
      expect(() => ext.on('error', () => {})).toThrow('expired');
      expect(() => ext.once('close', () => {})).toThrow('expired');
      expect(() => ext.off('exit', onExit)).toThrow('expired');
      expect(() => ext.stdin!.write('x')).toThrow('expired');
      expect(() => ext.stdin!.end()).toThrow('expired');
      expect(() => ext.stdin!.destroy!()).toThrow('expired');
      expect(() => ext.stdout!.on('data', () => {})).toThrow('expired');
      expect(() => ext.stdout!.off('data', onData)).toThrow('expired');
      expect(() => ext.stdout!.resume!()).toThrow('expired');
      expect(() => ext.stdout!.destroy!()).toThrow('expired');
      expect(killSpy).toHaveBeenCalledTimes(1);
      expect(unrefSpy).not.toHaveBeenCalled();
      expect(unrefChannelSpy).toHaveBeenCalledTimes(1);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledTimes(sendCallsBeforeRetire);
      expect(stdinWrite).not.toHaveBeenCalled();
      expect(stdinEnd).toHaveBeenCalledTimes(1);
      expect(stdinDestroy).not.toHaveBeenCalled();
      expect(stdoutResume).not.toHaveBeenCalled();
      expect(stdoutDestroy).not.toHaveBeenCalled();
    } finally {
      await scope.dispose();
    }
  });

  it('omits unavailable optional extended process IPC members and preserves PoIpcWorker Effect send parity', async () => {
    const scope = await PoServerScope.open('host');
    const makeNoIpcProcess = (withUndefinedFields: boolean) => ({
      pid: 1001,
      exitCode: null,
      signalCode: null,
      stdin: null,
      stdout: null,
      stderr: null,
      kill: vi.fn(() => true),
      on: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      ...(withUndefinedFields
        ? {
            send: undefined,
            disconnect: undefined,
            unrefChannel: undefined,
            unref: undefined,
          }
        : {}),
    });
    const spawnExtendedProcess = vi
      .fn()
      .mockReturnValueOnce(makeNoIpcProcess(false))
      .mockReturnValueOnce(makeNoIpcProcess(true));
    const rawWorkerSend = vi.fn((_message: object) => Effect.void);
    const start = vi.fn(() => Effect.sync(() => ({ send: rawWorkerSend })));
    let view!: PoServerScopeService;
    try {
      await scope.bind(PO_HOST_RUNTIME_CONTRACT, {
        kind: 'node',
        spawnExtendedProcess: spawnExtendedProcess as never,
        ipcWorkers: { start },
      });
      await scope.install([
        scopePlugin(
          'ipc-parity-consumer',
          (candidate) => {
            view = candidate;
          },
          { level: 'host', inject: [PO_HOST_RUNTIME_CONTRACT] },
        ),
      ]);

      const runtime = view.resolve(PO_HOST_RUNTIME_CONTRACT)!;
      const omitted = runtime.spawnExtendedProcess!('echo', ['no-ipc'], { env: {} });
      expect('connected' in omitted).toBe(false);
      expect('killed' in omitted).toBe(false);
      expect('send' in omitted).toBe(false);
      expect('disconnect' in omitted).toBe(false);
      expect('unrefChannel' in omitted).toBe(false);
      expect('unref' in omitted).toBe(false);

      const undefinedFields = runtime.spawnExtendedProcess!('echo', ['undef-ipc'], { env: {} });
      expect('send' in undefinedFields).toBe(false);
      expect('disconnect' in undefinedFields).toBe(false);
      expect('unrefChannel' in undefinedFields).toBe(false);
      expect('unref' in undefinedFields).toBe(false);

      const ipcWorkers = runtime.ipcWorkers!;
      const launch = ipcWorkers.start({
        source: 'export {}',
        cwd: '/tmp',
        environment: {},
        onMessage: vi.fn(),
        onOutput: vi.fn(),
        onError: vi.fn(),
        onClose: vi.fn(),
      });
      const worker = await Effect.runPromise(Effect.scoped(launch));
      const sendEffect = worker.send({ ok: true });
      expect(Effect.isEffect(sendEffect)).toBe(true);
      await Effect.runPromise(sendEffect);
      expect(rawWorkerSend).toHaveBeenCalledTimes(1);

      const alias = defineServiceContract<object>('test/ipc-worker-send-alias', { scope: 'host' });
      await expect(view.provide(alias, worker.send)).rejects.toThrow();
      await expect(view.provide(alias, sendEffect)).rejects.toThrow();

      await scope.uninstall(['ipc-parity-consumer']);
      await expect(Effect.runPromise(sendEffect)).rejects.toThrow('expired');
      await expect(Effect.runPromise(worker.send({ ok: false }))).rejects.toThrow('expired');
      expect(rawWorkerSend).toHaveBeenCalledTimes(1);
    } finally {
      await scope.dispose();
    }
  });

  it('admits declared optionalHostCapabilities only when bound at mount, preserves required/undeclared/consumer checks, and enforces lifecycle and generation fences', async () => {
    const scope = await PoServerScope.open('host');
    let stdoutWrites1 = 0;
    let stdoutWrites2 = 0;
    let observedView: PoServerScopeService | undefined;
    let observedOption: Option.Option<unknown> = Option.none();
    let mounts = 0;
    const optionalPlugin = defineEffectServerPlugin({
      name: 'optional-consumer',
      host: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              mounts += 1;
              observedOption = yield* Effect.serviceOption(PO_HOST_TERMINAL_CONTRACT);
              observedView = (yield* Context.Service<unknown, PoServerScopeService>(
                'po/server-scope',
              )) as PoServerScopeService;
            }),
            {
              inject: [PO_HOST_PROCESS_CONTRACT],
              optionalHostCapabilities: [PO_HOST_TERMINAL_CONTRACT, PO_HOST_NETWORK_CONTRACT],
            },
          ),
        ],
        contributions: {},
      },
    });
    try {
      // Required inject still blocks mount when missing, even when optional capabilities are declared.
      await scope.install([optionalPlugin]);
      expect(mounts).toBe(0);

      // Bind required capability only (Workers-like host): mount succeeds without optional capabilities.
      await scope.bind(PO_HOST_PROCESS_CONTRACT, { platform: 'linux', arch: 'x64', pid: 1, cwd: () => '/' });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(mounts).toBe(1);
      expect(Option.isNone(observedOption)).toBe(true);
      expect(observedView!.resolve(PO_HOST_TERMINAL_CONTRACT)).toBeUndefined();
      expect(observedView!.resolve(PO_HOST_NETWORK_CONTRACT)).toBeUndefined();

      // Binding an optional capability after mount does not retroactively expose it to a generation mounted without it.
      const terminalV1 = {
        isStdoutTTY: true,
        writeStdout: () => {
          stdoutWrites1 += 1;
        },
      };
      const unbindTerminal1 = await scope.bind(PO_HOST_TERMINAL_CONTRACT, terminalV1);
      expect(observedView!.resolve(PO_HOST_TERMINAL_CONTRACT)).toBeUndefined();

      // Bind an undeclared host capability too, then remount fresh to verify admission.
      await scope.bind(PO_WORKER_THREADS_CONTRACT, { spawnWorker: vi.fn() } as never);
      await scope.uninstall(['optional-consumer']);
      expect(await scope.install([optionalPlugin])).toEqual(['optional-consumer']);
      expect(mounts).toBe(2);
      expect(Option.isSome(observedOption)).toBe(true);
      const grantedTerminal = observedView!.resolve(PO_HOST_TERMINAL_CONTRACT)!;
      expect(grantedTerminal).toBeDefined();
      grantedTerminal.writeStdout!('hello');
      expect(stdoutWrites1).toBe(1);
      // Absent optional capability remains undefined; undeclared host capability remains denied.
      expect(observedView!.resolve(PO_HOST_NETWORK_CONTRACT)).toBeUndefined();
      expect(observedView!.resolve(PO_WORKER_THREADS_CONTRACT)).toBeUndefined();

      // Withdrawing a granted optional host capability expires the old handle and remounts without it.
      await unbindTerminal1();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(mounts).toBe(3);
      expect(() => grantedTerminal.writeStdout!('stale')).toThrow('expired');
      expect(observedView!.resolve(PO_HOST_TERMINAL_CONTRACT)).toBeUndefined();

      // Rebinding and remounting grants a fresh fenced handle.
      await scope.bind(PO_HOST_TERMINAL_CONTRACT, {
        isStdoutTTY: true,
        writeStdout: () => {
          stdoutWrites2 += 1;
        },
      });
      await scope.uninstall(['optional-consumer']);
      expect(await scope.install([optionalPlugin])).toEqual(['optional-consumer']);
      expect(mounts).toBe(4);
      const reboundTerminal = observedView!.resolve(PO_HOST_TERMINAL_CONTRACT)!;
      reboundTerminal.writeStdout!('fresh');
      expect(stdoutWrites2).toBe(1);

      // Consumer-restricted host capability in optionalHostCapabilities is denied for non-vault packages.
      const notices: string[] = [];
      const badVaultOptional = scopePlugin('non-vault-optional', undefined, {
        level: 'host',
        optionalHostCapabilities: [PO_VAULT_KEY_FILES_CONTRACT],
      });
      expect(await scope.install([badVaultOptional], { onNotice: (m) => notices.push(m) })).not.toContain(
        'non-vault-optional',
      );
      expect(notices.join('\n')).toContain('Unauthorized injection of po/vault-key-files');

      // Unmounting expires the granted optional handle.
      await scope.uninstall(['optional-consumer']);
      expect(() => reboundTerminal.writeStdout!('after-unmount')).toThrow('expired');
    } finally {
      await scope.dispose();
    }
  });

  function stubWebSecurityCrypto(tag: string) {
    const verify = vi.fn(() => true);
    const signEnvelopeBytes = vi.fn(() => `sig:${tag}`);
    const service: WebSecurityCryptoService = {
      convertEcdhKey: vi.fn(() => undefined),
      createCipheriv: vi.fn() as never,
      createDecipheriv: vi.fn() as never,
      createECDH: vi.fn() as never,
      createHash: vi.fn() as never,
      createPublicKey: vi.fn() as never,
      hkdfSync: vi.fn(() => new Uint8Array()),
      signEnvelopeBytes,
      verify,
    };
    return { service, verify, signEnvelopeBytes };
  }

  const testHost = (scope: 'host' | 'workspace') =>
    createPoServerHost({ scope, context: { scope, onNotice: () => {} } });
  it('admits WebSecurityCrypto only with declared PO_HOST_CRYPTO_CONTRACT and fences aliases', async () => {
    const scope = await PoServerScope.open('host');
    const noCryptoScope = await PoServerScope.open('host');
    const optionalScope = await PoServerScope.open('host');
    const cryptoStub = stubWebSecurityCrypto('host');
    const optionalStub = stubWebSecurityCrypto('optional');
    let undeclaredObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let declaredObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let declaredView: PoServerScopeService | undefined;
    let absentObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let optionalObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let optionalMounts = 0;
    try {
      const basePlatform = createNodePlatform();
      await scope.serve({
        host: testHost('host'),
        platform: { ...basePlatform, webSecurityCrypto: cryptoStub.service },
      });
      await scope.install([
        defineEffectServerPlugin({
          name: 'undeclared-crypto',
          host: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  undeclaredObserved = yield* Effect.serviceOption(WebSecurityCrypto);
                }),
              ),
            ],
            contributions: {},
          },
        }),
        defineEffectServerPlugin({
          name: 'declared-crypto',
          host: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  declaredObserved = yield* Effect.serviceOption(WebSecurityCrypto);
                  declaredView = (yield* Context.Service<unknown, PoServerScopeService>(
                    'po/server-scope',
                  )) as PoServerScopeService;
                }),
                { inject: [PO_HOST_CRYPTO_CONTRACT] },
              ),
            ],
            contributions: {},
          },
        }),
      ]);
      expect(Option.isNone(undeclaredObserved)).toBe(true);
      expect(Option.isSome(declaredObserved)).toBe(true);
      const granted = Option.getOrThrow(declaredObserved);
      expect(granted).not.toBe(cryptoStub.service);
      expect(granted.signEnvelopeBytes({ type: 'private' }, new Uint8Array([1]))).toBe('sig:host');
      expect(cryptoStub.signEnvelopeBytes).toHaveBeenCalledTimes(1);
      for (const value of [granted, granted.verify, { verify: granted.verify }])
        await expect(declaredView!.provide({ name: 'test/leak', scope: 'host' }, value)).rejects.toThrow('alias');

      // When platform.webSecurityCrypto is omitted, injecting PO_HOST_CRYPTO_CONTRACT yields None.
      await noCryptoScope.serve({
        host: testHost('host'),
        platform: { ...basePlatform, webSecurityCrypto: undefined },
      });
      await noCryptoScope.install([
        defineEffectServerPlugin({
          name: 'declared-without-platform-crypto',
          host: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  absentObserved = yield* Effect.serviceOption(WebSecurityCrypto);
                }),
                { inject: [PO_HOST_CRYPTO_CONTRACT] },
              ),
            ],
            contributions: {},
          },
        }),
      ]);
      expect(Option.isNone(absentObserved)).toBe(true);

      // Optional PO_HOST_CRYPTO_CONTRACT admits WebSecurityCrypto only when bound at mount.
      await optionalScope.serve({
        host: testHost('host'),
        platform: { ...basePlatform, hostCrypto: undefined, webSecurityCrypto: optionalStub.service },
      });
      const optionalPlugin = defineEffectServerPlugin({
        name: 'optional-crypto',
        host: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                optionalMounts += 1;
                optionalObserved = yield* Effect.serviceOption(WebSecurityCrypto);
              }),
              { optionalHostCapabilities: [PO_HOST_CRYPTO_CONTRACT] },
            ),
          ],
          contributions: {},
        },
      });
      await optionalScope.install([optionalPlugin]);
      expect(optionalMounts).toBe(1);
      expect(Option.isNone(optionalObserved)).toBe(true);

      // Binding PO_HOST_CRYPTO_CONTRACT after mount does not retroactively grant WebSecurityCrypto until remount.
      await optionalScope.bind(PO_HOST_CRYPTO_CONTRACT, basePlatform.hostCrypto!);
      expect(optionalMounts).toBe(1);
      expect(Option.isNone(optionalObserved)).toBe(true);

      await optionalScope.uninstall(['optional-crypto']);
      await optionalScope.install([optionalPlugin]);
      expect(optionalMounts).toBe(2);
      expect(Option.isSome(optionalObserved)).toBe(true);
      expect(Option.getOrThrow(optionalObserved).signEnvelopeBytes({ type: 'private' }, new Uint8Array([2]))).toBe(
        'sig:optional',
      );
    } finally {
      await optionalScope.dispose();
      await noCryptoScope.dispose();
      await scope.dispose();
    }
  });

  it('isolates WebSecurityCrypto across levels, sibling scopes, and withoutScopeGrants', async () => {
    const basePlatform = createNodePlatform();
    const hostAStub = stubWebSecurityCrypto('host-a');
    const workspaceAStub = stubWebSecurityCrypto('workspace-a');
    const hostBStub = stubWebSecurityCrypto('host-b');
    expect(
      Context.getOption(withoutScopeGrants(Context.make(WebSecurityCrypto, hostAStub.service)), WebSecurityCrypto)._tag,
    ).toBe('None');
    const hostA = await PoServerScope.open('host');
    const workspaceA = await PoServerScope.open('workspace', hostA);
    const workspaceB = await PoServerScope.open('workspace', hostA);
    const hostB = await PoServerScope.open('host');
    const hostC = await PoServerScope.open('host');
    let hostRootObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let leasedChildObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let workspaceAObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let workspaceBObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let hostBObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let hostCObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    try {
      await hostA.serve({
        host: testHost('host'),
        platform: { ...basePlatform, webSecurityCrypto: hostAStub.service },
      });
      await workspaceA.serve({
        host: testHost('workspace'),
        platform: { ...basePlatform, webSecurityCrypto: workspaceAStub.service },
      });
      await workspaceB.serve({
        host: testHost('workspace'),
        platform: { ...basePlatform, webSecurityCrypto: undefined },
      });
      await hostB.serve({
        host: testHost('host'),
        platform: { ...basePlatform, webSecurityCrypto: hostBStub.service },
      });
      await hostC.serve({
        host: testHost('host'),
        platform: { ...basePlatform, webSecurityCrypto: undefined },
      });

      // Multi-level plugin: host injects PO_HOST_CRYPTO_CONTRACT, workspace leases host root without workspace injection.
      const baseMultiLevel = defineEffectServerPlugin({
        name: 'multi-level-crypto',
        host: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                hostRootObserved = yield* Effect.serviceOption(WebSecurityCrypto);
              }),
              { inject: [PO_HOST_CRYPTO_CONTRACT] },
            ),
          ],
          contributions: {},
        },
        workspace: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                leasedChildObserved = yield* Effect.serviceOption(WebSecurityCrypto);
              }),
            ),
          ],
          contributions: {},
        },
      });
      const multiLevelPlugin = { ...baseMultiLevel, injects: { host: baseMultiLevel.injects.host } };
      await hostA.install([multiLevelPlugin]);
      await workspaceB.install([multiLevelPlugin]);
      expect(Option.isSome(hostRootObserved)).toBe(true);
      expect(Option.isNone(leasedChildObserved)).toBe(true);

      // Undeclared workspace plugin does not inherit ancestor webSecurityCrypto.
      let undeclaredWorkspaceObserved: Option.Option<WebSecurityCryptoService> = Option.none();
      await workspaceB.install([
        defineEffectServerPlugin({
          name: 'ws-b-undeclared',
          workspace: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  undeclaredWorkspaceObserved = yield* Effect.serviceOption(WebSecurityCrypto);
                }),
              ),
            ],
            contributions: {},
          },
        }),
      ]);
      expect(Option.isNone(undeclaredWorkspaceObserved)).toBe(true);
      // Explicit child injection resolves nearest ancestor or local scope webSecurityCrypto without cross-scope leaks.
      const readerPlugin = (
        name: string,
        level: 'host' | 'workspace',
        capture: (value: Option.Option<WebSecurityCryptoService>) => void,
      ) =>
        defineEffectServerPlugin({
          name,
          [level]: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  capture(yield* Effect.serviceOption(WebSecurityCrypto));
                }),
                { inject: [PO_HOST_CRYPTO_CONTRACT] },
              ),
            ],
            contributions: {},
          },
        });
      await workspaceA.install([readerPlugin('ws-a-reader', 'workspace', (value) => (workspaceAObserved = value))]);
      await workspaceB.install([readerPlugin('ws-b-reader', 'workspace', (value) => (workspaceBObserved = value))]);
      await hostB.install([readerPlugin('host-b-reader', 'host', (value) => (hostBObserved = value))]);
      await hostC.install([readerPlugin('host-c-reader', 'host', (value) => (hostCObserved = value))]);

      expect(Option.getOrThrow(workspaceAObserved).signEnvelopeBytes({ type: 'private' }, new Uint8Array())).toBe(
        'sig:workspace-a',
      );
      expect(Option.getOrThrow(workspaceBObserved).signEnvelopeBytes({ type: 'private' }, new Uint8Array())).toBe(
        'sig:host-a',
      );
      expect(Option.getOrThrow(hostBObserved).signEnvelopeBytes({ type: 'private' }, new Uint8Array())).toBe(
        'sig:host-b',
      );
      expect(Option.isNone(hostCObserved)).toBe(true);
    } finally {
      await hostC.dispose();
      await hostB.dispose();
      await workspaceB.dispose();
      await workspaceA.dispose();
      await hostA.dispose();
    }
  });

  it('revokes WebSecurityCrypto grants on uninstall, PO_HOST_CRYPTO_CONTRACT withdrawal, and scope disposal', async () => {
    const basePlatform = createNodePlatform();
    const uninstallStub = stubWebSecurityCrypto('uninstall');
    const unbindStub = stubWebSecurityCrypto('unbind');
    const disposeStub = stubWebSecurityCrypto('dispose');
    const uninstallScope = await PoServerScope.open('host');
    const unbindScope = await PoServerScope.open('host');
    const disposeScope = await PoServerScope.open('host');
    let uninstallGrant: WebSecurityCryptoService | undefined;
    let unbindObserved: Option.Option<WebSecurityCryptoService> = Option.none();
    let unbindMounts = 0;
    let disposeGrant: WebSecurityCryptoService | undefined;
    try {
      // 1. Uninstall expires both the granted object and detached methods.
      await uninstallScope.serve({
        host: testHost('host'),
        platform: { ...basePlatform, webSecurityCrypto: uninstallStub.service },
      });
      await uninstallScope.install([
        defineEffectServerPlugin({
          name: 'uninstall-crypto',
          host: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  uninstallGrant = yield* WebSecurityCrypto;
                }),
                { inject: [PO_HOST_CRYPTO_CONTRACT] },
              ),
            ],
            contributions: {},
          },
        }),
      ]);
      const detachedVerify = uninstallGrant!.verify;
      expect(detachedVerify('sha256', new Uint8Array(), { type: 'public' }, new Uint8Array())).toBe(true);
      expect(uninstallStub.verify).toHaveBeenCalledTimes(1);
      await uninstallScope.uninstall(['uninstall-crypto']);
      expect(() => uninstallGrant!.verify('sha256', new Uint8Array(), { type: 'public' }, new Uint8Array())).toThrow(
        'expired',
      );
      expect(() => detachedVerify('sha256', new Uint8Array(), { type: 'public' }, new Uint8Array())).toThrow('expired');
      expect(uninstallStub.verify).toHaveBeenCalledTimes(1);

      // 2. Withdrawing PO_HOST_CRYPTO_CONTRACT expires the old WebSecurityCrypto handle and remounts without it.
      await unbindScope.serve({
        host: testHost('host'),
        platform: { ...basePlatform, hostCrypto: undefined, webSecurityCrypto: unbindStub.service },
      });
      const unbindCrypto = await unbindScope.bind(PO_HOST_CRYPTO_CONTRACT, basePlatform.hostCrypto!);
      await unbindScope.install([
        defineEffectServerPlugin({
          name: 'unbind-crypto',
          host: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  unbindMounts += 1;
                  unbindObserved = yield* Effect.serviceOption(WebSecurityCrypto);
                }),
                { optionalHostCapabilities: [PO_HOST_CRYPTO_CONTRACT] },
              ),
            ],
            contributions: {},
          },
        }),
      ]);
      expect(unbindMounts).toBe(1);
      const beforeUnbind = Option.getOrThrow(unbindObserved);
      expect(beforeUnbind.verify('sha256', new Uint8Array(), { type: 'public' }, new Uint8Array())).toBe(true);
      await unbindCrypto();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unbindMounts).toBe(2);
      expect(Option.isNone(unbindObserved)).toBe(true);
      expect(() => beforeUnbind.verify('sha256', new Uint8Array(), { type: 'public' }, new Uint8Array())).toThrow(
        'expired',
      );
      expect(unbindStub.verify).toHaveBeenCalledTimes(1);

      // 3. Disposing the scope expires the granted WebSecurityCrypto handle.
      await disposeScope.serve({
        host: testHost('host'),
        platform: { ...basePlatform, webSecurityCrypto: disposeStub.service },
      });
      await disposeScope.install([
        defineEffectServerPlugin({
          name: 'dispose-crypto',
          host: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  disposeGrant = yield* WebSecurityCrypto;
                }),
                { inject: [PO_HOST_CRYPTO_CONTRACT] },
              ),
            ],
            contributions: {},
          },
        }),
      ]);
      expect(disposeGrant!.verify('sha256', new Uint8Array(), { type: 'public' }, new Uint8Array())).toBe(true);
      await disposeScope.dispose();
      expect(() => disposeGrant!.verify('sha256', new Uint8Array(), { type: 'public' }, new Uint8Array())).toThrow(
        'expired',
      );
      expect(disposeStub.verify).toHaveBeenCalledTimes(1);
    } finally {
      await disposeScope.dispose();
      await unbindScope.dispose();
      await uninstallScope.dispose();
    }
  });

  it('protects WEB_SECURITY_CRYPTO_SERVICE from spoofing, direct resolution, and direct injection', async () => {
    expect(isProtectedServiceName(WEB_SECURITY_CRYPTO_SERVICE)).toBe(true);
    const scope = await PoServerScope.open('host');
    const stub = stubWebSecurityCrypto('spoof');
    let view: PoServerScopeService | undefined;
    try {
      await scope.serve({
        host: testHost('host'),
        platform: createNodePlatform(),
      });
      await scope.install([
        defineEffectServerPlugin({
          name: 'spoof-attempt',
          host: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  view = (yield* Context.Service<unknown, PoServerScopeService>(
                    'po/server-scope',
                  )) as PoServerScopeService;
                }),
              ),
            ],
            contributions: {},
          },
        }),
      ]);
      const fakeHostContract = defineServiceContract<WebSecurityCryptoService>(WEB_SECURITY_CRYPTO_SERVICE, {
        scope: 'host',
      });
      const fakeWorkspaceContract = defineServiceContract<WebSecurityCryptoService>(WEB_SECURITY_CRYPTO_SERVICE, {
        scope: 'workspace',
      });
      await expect(view!.provide(fakeHostContract, stub.service)).rejects.toThrow('Unauthorized provider');
      await expect(view!.provide(fakeWorkspaceContract, stub.service)).rejects.toThrow('Unauthorized provider');
      expect(view!.resolve(fakeHostContract)).toBeUndefined();
      let attached = false;
      view!.follow(fakeHostContract, () => {
        attached = true;
      });
      expect(attached).toBe(false);
      let directInjectRan = false;
      const installed = await scope.install([
        defineEffectServerPlugin({
          name: 'direct-inject-attempt',
          host: {
            roots: [
              defineRoot(
                Effect.sync(() => {
                  directInjectRan = true;
                }),
                { inject: [fakeHostContract] },
              ),
            ],
            contributions: {},
          },
        }),
      ]);
      expect(installed).toEqual(['spoof-attempt']);
      expect(directInjectRan).toBe(false);
    } finally {
      await scope.dispose();
    }
  });

  it('preserves native WebSecurityCrypto factory handles including chaining and revokes them on retirement', async () => {
    const basePlatform = createNodePlatform();
    const nativeCrypto = basePlatform.webSecurityCrypto!;
    const scope = await PoServerScope.open('host');
    const customScope = await PoServerScope.open('host');
    let granted: WebSecurityCryptoService | undefined;
    let view: PoServerScopeService | undefined;
    let customGranted: WebSecurityCryptoService | undefined;
    let customView: PoServerScopeService | undefined;
    try {
      await scope.serve({
        host: testHost('host'),
        platform: basePlatform,
      });
      await scope.install([
        defineEffectServerPlugin({
          name: 'native-crypto-handles',
          host: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  granted = yield* WebSecurityCrypto;
                  view = (yield* Context.Service<unknown, PoServerScopeService>(
                    'po/server-scope',
                  )) as PoServerScopeService;
                }),
                { inject: [PO_HOST_CRYPTO_CONTRACT] },
              ),
            ],
            contributions: {},
          },
        }),
      ]);

      // 1. Hash + chaining matches native behavior and identity.
      const hash = granted!.createHash('sha256');
      const chainedHash = hash.update('part-1');
      expect(chainedHash).toBe(hash);
      expect(chainedHash.update('part-2').digest('base64url')).toBe(
        nativeCrypto.createHash('sha256').update('part-1').update('part-2').digest('base64url'),
      );
      const liveHash = granted!.createHash('sha256');
      const liveChainedHash = liveHash.update('a');
      const detachedHashUpdate = liveHash.update;
      const detachedHashDigest = liveHash.digest;

      // 2. Cipher + Decipher + setAuthTag chaining round-trip matches native behavior.
      const key = new Uint8Array(32).fill(7);
      const iv = new Uint8Array(12).fill(9);
      const plaintext = new TextEncoder().encode('hello-web-security');
      const cipher = granted!.createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = new Uint8Array([...cipher.update(plaintext), ...cipher.final()]);
      const authTag = cipher.getAuthTag();
      const decipher = granted!.createDecipheriv('aes-256-gcm', key, iv);
      const chainedDecipher = decipher.setAuthTag(authTag) as ReturnType<WebSecurityCryptoService['createDecipheriv']>;
      expect(chainedDecipher).toBe(decipher);
      const decrypted = new Uint8Array([...chainedDecipher.update(ciphertext), ...chainedDecipher.final()]);
      expect(decrypted).toEqual(plaintext);
      const liveCipher = granted!.createCipheriv('aes-256-gcm', key, iv);
      const liveDecipher = granted!.createDecipheriv('aes-256-gcm', key, iv);
      const detachedCipherUpdate = liveCipher.update;
      const detachedDecipherSetAuthTag = liveDecipher.setAuthTag;

      // 3. ECDH matches native peer shared secret.
      const alice = granted!.createECDH('prime256v1');
      const bob = nativeCrypto.createECDH('prime256v1');
      alice.generateKeys();
      bob.generateKeys();
      expect(alice.computeSecret(bob.getPublicKey())).toEqual(bob.computeSecret(alice.getPublicKey()));
      const detachedComputeSecret = alice.computeSecret;

      // 4. PublicKey preserves getters, export formats, and direct verification.
      const pair = basePlatform.hostCrypto!.generateKeyPairSync!('prime256v1');
      const derSig = basePlatform.hostCrypto!.signSync!('sha256', plaintext, pair.privateKey, 'der');
      const pubKey = granted!.createPublicKey(pair.publicKey);
      expect(pubKey.type).toBe('public');
      expect(pubKey.asymmetricKeyType).toBe('ec');
      expect(pubKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
      expect(pubKey.export({ type: 'spki', format: 'der' }).byteLength).toBeGreaterThan(0);
      expect(pubKey.export({ type: 'spki', format: 'pem' })).toBe(pair.publicKey);
      expect(pubKey.export({ format: 'jwk' }).crv).toBe('P-256');
      expect(granted!.verify('sha256', plaintext, pubKey, derSig)).toBe(true);
      const detachedExport = pubKey.export;

      // 5. Factory handles and detached methods cannot be aliased as ordinary services.
      for (const value of [
        liveHash,
        liveHash.update,
        liveCipher,
        liveCipher.update,
        liveDecipher,
        liveDecipher.setAuthTag,
        alice,
        alice.computeSecret,
        pubKey,
        pubKey.export,
      ])
        await expect(view!.provide({ name: 'test/leak-handle', scope: 'host' }, value)).rejects.toThrow('alias');

      // 6. Uninstall revokes all previously acquired handles, chained handles, detached methods, and getters.
      await scope.uninstall(['native-crypto-handles']);
      expect(() => liveHash.update('b')).toThrow('expired');
      expect(() => liveChainedHash.digest('base64url')).toThrow('expired');
      expect(() => detachedHashUpdate('c')).toThrow('expired');
      expect(() => detachedHashDigest('base64url')).toThrow('expired');
      expect(() => liveCipher.update(plaintext)).toThrow('expired');
      expect(() => liveCipher.final()).toThrow('expired');
      expect(() => liveCipher.getAuthTag()).toThrow('expired');
      expect(() => detachedCipherUpdate(plaintext)).toThrow('expired');
      expect(() => liveDecipher.setAuthTag(authTag)).toThrow('expired');
      expect(() => liveDecipher.update(ciphertext)).toThrow('expired');
      expect(() => liveDecipher.final()).toThrow('expired');
      expect(() => detachedDecipherSetAuthTag(authTag)).toThrow('expired');
      expect(() => alice.generateKeys()).toThrow('expired');
      expect(() => alice.getPublicKey()).toThrow('expired');
      expect(() => alice.computeSecret(bob.getPublicKey())).toThrow('expired');
      expect(() => detachedComputeSecret(bob.getPublicKey())).toThrow('expired');
      expect(() => pubKey.type).toThrow('expired');
      expect(() => pubKey.asymmetricKeyType).toThrow('expired');
      expect(() => pubKey.asymmetricKeyDetails).toThrow('expired');
      expect(() => pubKey.export({ format: 'jwk' })).toThrow('expired');
      expect(() => detachedExport({ format: 'jwk' })).toThrow('expired');

      // 7. Distinct chained handles returned by custom update/setAuthTag implementations are also guarded and revoked.
      const chainedHashDigestSpy = vi.fn(() => 'chained-digest');
      const chainedDecipherFinalSpy = vi.fn(() => new Uint8Array([1]));
      const customStub: WebSecurityCryptoService = {
        ...stubWebSecurityCrypto('custom-chain').service,
        createHash: () => ({
          update: () => ({
            update: vi.fn() as never,
            digest: chainedHashDigestSpy,
          }),
          digest: vi.fn(() => 'root-digest'),
        }),
        createDecipheriv: () => ({
          setAuthTag: () => ({
            setAuthTag: vi.fn(),
            update: vi.fn(() => new Uint8Array()),
            final: chainedDecipherFinalSpy,
          }),
          update: vi.fn(() => new Uint8Array()),
          final: vi.fn(() => new Uint8Array()),
        }),
      };
      await customScope.serve({
        host: testHost('host'),
        platform: { ...basePlatform, webSecurityCrypto: customStub },
      });
      await customScope.install([
        defineEffectServerPlugin({
          name: 'custom-chain-handles',
          host: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  customGranted = yield* WebSecurityCrypto;
                  customView = (yield* Context.Service<unknown, PoServerScopeService>(
                    'po/server-scope',
                  )) as PoServerScopeService;
                }),
                { inject: [PO_HOST_CRYPTO_CONTRACT] },
              ),
            ],
            contributions: {},
          },
        }),
      ]);
      const nextHash = customGranted!.createHash('sha256').update('a');
      const nextDecipher = customGranted!.createDecipheriv('aes-256-gcm', key, iv).setAuthTag(authTag) as ReturnType<
        WebSecurityCryptoService['createDecipheriv']
      >;
      expect(nextHash.digest('base64url')).toBe('chained-digest');
      expect(nextDecipher.final()).toEqual(new Uint8Array([1]));
      for (const value of [nextHash, nextHash.digest, nextDecipher, nextDecipher.final])
        await expect(customView!.provide({ name: 'test/leak-chained', scope: 'host' }, value)).rejects.toThrow('alias');
      await customScope.uninstall(['custom-chain-handles']);
      expect(() => nextHash.digest('base64url')).toThrow('expired');
      expect(() => nextDecipher.final()).toThrow('expired');
      expect(chainedHashDigestSpy).toHaveBeenCalledTimes(1);
      expect(chainedDecipherFinalSpy).toHaveBeenCalledTimes(1);
    } finally {
      await customScope.dispose();
      await scope.dispose();
    }
  });
});
