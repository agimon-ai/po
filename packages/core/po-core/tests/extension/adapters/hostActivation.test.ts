import { DiTransactionCoordinator } from '@agimon-ai/po-di/transaction';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { PO_HOST_SERVICES_CONTRACT, type PoHostContribution } from '../../../src/schemas/hostServices';
import type { PoApiContext, PoApiHandler } from '../../../src/schemas/packageApi';
import type { PoServerHostService } from '../../../src/schemas/serverPlugin';
import type { PoProviderGate, PoServerScopeService } from '../../../src/schemas/serverScope';
import { bindGenerationContext, generationContext, makeGenerationGate } from '../../../src/server/generationGate';
import { PoServerScope } from '../../../src/server/serverScope';
import { packageScope } from '../../../src/server/serverScopeAccess';
import { createHostServicesRegistry, type CreateHostServicesRegistryOptions } from '../../../src/services/hostServices';
import { createPoServerHost } from '../../../src/services/serverHost';
import { scopePlugin } from '../../support/effectPlugin';

bindGenerationContext(createNodePlatform().asyncContext);

const owner = (workspaceId: string) => ({ scope: 'workspace', context: { workspaceId } }) as PoServerHostService;
const ranks = new Map([
  ['a', 0],
  ['b', 1],
]);
const options: CreateHostServicesRegistryOptions = {
  identify: (host) => host.context.workspaceId,
  rank: (id) => ranks.get(id),
  onNotice: () => {},
  open: async () => ({
    scope: {} as PoServerScopeService,
    host: { context: {} as PoApiContext, registerApi: () => ({ dispose() {} }) },
    provide: async () => async () => {},
    dispose: async () => {},
  }),
};

it.each([
  [undefined, undefined, false, false],
  [true, false, false, false],
  [false, true, false, false],
  [false, false, true, false],
  [false, false, false, true],
] as const)('handoff %s to %s (force %s) overlaps: %s', async (previous, next, force, overlap) => {
  const log: string[] = [];
  const registry = createHostServicesRegistry({ ...options, exclusive: force });
  const offer = (name: string, exclusive: boolean | undefined): PoHostContribution => ({
    packageName: 'test',
    ...(exclusive === undefined ? {} : { exclusive }),
    activate() {
      log.push(name);
      return () => void log.push('stop');
    },
  });
  registry.register(owner('b'), offer('b', previous));
  await registry.reconcile();
  registry.register(owner('a'), offer('a', next));
  await registry.reconcile();
  expect(log).toEqual(overlap ? ['b', 'a', 'stop'] : ['b', 'stop', 'a']);
  await registry.close();
});

it('retries after an election change but not repeated reconciliation of a failed offer', async () => {
  let rank = 0;
  const registry = createHostServicesRegistry({ ...options, rank: () => rank });
  const activate = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(undefined);
  registry.register(owner('a'), { packageName: 'test', activate });
  await registry.reconcile();
  await registry.reconcile();
  expect(activate).toHaveBeenCalledTimes(1);
  rank++;
  await registry.reconcile();
  expect(registry.owner('test')).toBe('a');
  await registry.close();
});

it('isolates staged offers, rejects stale publication and promotes retained withdrawals', async () => {
  const coordinator = new DiTransactionCoordinator(() => true);
  const registry = createHostServicesRegistry({ ...options, cellFactory: coordinator.factory });
  const activate = vi.fn();
  const candidate = { packageName: 'test', activate };
  const aborted = coordinator.begin();
  aborted.stage('host', registry, {}).register(owner('a'), candidate);
  await registry.reconcile();
  expect(activate).not.toHaveBeenCalled();
  await aborted.abort();
  const stale = coordinator.begin();
  stale.stage('host', registry, {}).register(owner('a'), candidate);
  stale.prepareCommit();
  registry.register(owner('b'), { packageName: 'other', activate() {} });
  expect(stale.commit()).toBe(false);
  await stale.abort();
  const tx = coordinator.begin();
  const withdraw = tx.stage('host', registry, {}).register(owner('a'), candidate);
  tx.prepareCommit();
  expect(tx.commit()).toBe(true);
  expect(activate).not.toHaveBeenCalled();
  await tx.postCommit();
  expect(activate).toHaveBeenCalledOnce();
  withdraw();
  await registry.reconcile();
  expect(registry.owner('test')).toBeUndefined();
  await registry.close();
});

it('registers each shared host surface once across 13 concurrent workspace mounts', async () => {
  const root = await PoServerScope.open('host');
  const platform = createNodePlatform();
  const names = ['@agimon-ai/po-agimon', '@agimon-ai/po-environment', '@agimon-ai/po-ios'];
  const ids = Array.from({ length: 13 }, (_, index) => 'workspace-' + index);
  const owners = new Map(names.map((name, index) => [name, ids[12 - index]!]));
  const failed = vi.fn();
  const activate = vi.fn();
  const registry = createHostServicesRegistry({
    ...options,
    cellFactory: root.transactionFactory(),
    registrationOwner: (name) => owners.get(name),
    rank: (id, name) => (owners.get(name) === id ? 0 : undefined),
    onNotice: failed,
  });
  const register = vi.spyOn(registry, 'register');
  const attached = vi.fn();
  const plugins = names.map((packageName) =>
    scopePlugin(
      packageName,
      (scope, host) =>
        scope.follow(PO_HOST_SERVICES_CONTRACT, (services) => {
          attached(packageName);
          return services.register(host, { packageName, activate });
        }),
      { level: 'workspace' },
    ),
  );
  const workspaces = await Promise.all(
    ids.map(async (workspaceId) => {
      const scope = await PoServerScope.open('workspace', root);
      const host = createPoServerHost({
        scope: 'workspace',
        context: { scope: 'workspace', workspaceId, cwd: '/repo', onNotice: failed },
      });
      await scope.serve({ host, platform });
      return { scope, host };
    }),
  );
  try {
    await root.bind(PO_HOST_SERVICES_CONTRACT, registry);
    await Promise.all(workspaces.map(({ scope }) => scope.install(plugins, { onPackageFailed: failed })));
    await registry.reconcile();
    await registry.reconcile();
    expect(failed).not.toHaveBeenCalled();
    for (const { scope } of workspaces) expect(scope.loadedPackages()).toHaveLength(3);
    expect(attached).toHaveBeenCalledTimes(3);
    expect(register.mock.calls.map(([, contribution]) => contribution.packageName).sort()).toEqual(names);
    expect(activate).toHaveBeenCalledTimes(3);
    for (const name of names) expect(registry.owner(name)).toBe(owners.get(name));

    owners.set(names[0]!, ids[0]!);
    await registry.reconcile();
    expect(register).toHaveBeenCalledTimes(4);
    expect(registry.owner(names[0]!)).toBe(ids[0]);
  } finally {
    await registry.close();
    await root.dispose();
    for (const { host } of workspaces) host.dispose();
  }
});
it('drains requests and fences detached host and start context methods, even with binding versions', async () => {
  const context = Object.freeze({
    scope: 'host',
    configurationChanged: vi.fn(),
    sessionService: Object.freeze({ read: vi.fn() }),
  }) as unknown as PoApiContext;
  let handler!: PoApiHandler;
  let retained!: () => void;
  let nested!: () => void;
  let apiMethod!: () => void;
  let resolve!: (response: Response) => void;
  const end = new Promise<Response>((done) => {
    resolve = done;
  });
  const registry = createHostServicesRegistry({
    ...options,
    open: async (name, metadata) => ({
      ...(await options.open(name, metadata)),
      version: () => 1,
      host: {
        context,
        registerApi(api) {
          handler = api.start(context);
          return { dispose() {} };
        },
      },
    }),
  });
  const withdraw = registry.register(owner('a'), {
    packageName: 'test',
    activate({ host }) {
      retained = host.context.configurationChanged!;
      nested = (host.context.sessionService as unknown as { read(): void }).read;
      host.registerApi({
        basePath: 'test',
        start(ctx) {
          apiMethod = ctx.configurationChanged!;
          return { fetch: () => end, close() {} };
        },
      });
    },
  });
  await registry.reconcile();
  retained();
  nested();
  apiMethod();
  const request = new Request('https://example.test');
  const pending = handler.fetch(request);
  withdraw();
  const done = vi.fn();
  const settled = registry.reconcile().then(done);
  await vi.waitFor(() => expect(retained).toThrow('Host activation ended.'));
  expect(nested).toThrow('Host activation ended.');
  expect(apiMethod).toThrow('Host activation ended.');
  expect((await handler.fetch(request)).status).toBe(503);
  expect(done).not.toHaveBeenCalled();
  resolve(new Response('ok'));
  expect(await (await pending).text()).toBe('ok');
  await settled;
  await registry.close();
});

it('keeps permanent host cleanups constant across repeated owner elections', async () => {
  const scope = await PoServerScope.open('host');
  const host = createPoServerHost({ scope: 'host', context: { scope: 'host', onNotice() {} } });
  let winner = 'host';
  const registry = createHostServicesRegistry({
    ...options,
    rank: (id) => (id === winner ? 0 : 1),
    open: async (_, metadata) => scope.openActivationSite(metadata),
  });
  try {
    await scope.serve({ host, platform: createNodePlatform() });
    const cleanups = (scope as unknown as { serveCleanups: unknown[] }).serveCleanups;
    const before = cleanups.length;
    let count = 0;
    for (const id of ['host', 'a', 'b'])
      registry.register(owner(id), {
        packageName: 'test',
        activate({ scope }) {
          count++;
          scope.own(() => {
            count--;
          });
        },
      });
    for (let i = 0; i < 24; i++) {
      winner = ['host', 'a', 'b', 'a'][i % 4]!;
      await registry.reconcile();
      expect(registry.owner('test')).toBe(winner);
      expect(count).toBe(1);
      expect(cleanups).toHaveLength(before);
    }
    await registry.close();
    expect(count).toBe(0);
  } finally {
    await registry.close();
    await scope.dispose();
    host.dispose();
  }
});

it.each([true, false])(
  'authorizes activation independently of a version callback (%s) and propagates offering generation revocation',
  async (versioned) => {
    const gate = makeGenerationGate();
    const read = vi.fn();
    const registry = createHostServicesRegistry({
      ...options,
      open: async (name, metadata) => ({
        ...(await options.open(name, metadata)),
        ...(versioned ? { version: () => 0 } : {}),
        scope: { level: 'host', resolve: () => registry } as unknown as PoServerScopeService,
        host: {
          context: { configurationChanged: read } as unknown as PoApiContext,
          registerApi: () => ({ dispose() {} }),
        },
      }),
    });
    const scope = packageScope(
      { level: 'workspace', resolve: () => registry } as unknown as PoServerScopeService,
      { owner: { kind: 'package', packageName: 'test', origin: 'personal' }, contracts: [] },
      () => true,
      () => 1,
      () => {},
      undefined,
      'package',
      gate,
    );
    const observed: unknown[] = [];
    let retained!: () => void;
    let signal!: AbortSignal;
    scope.resolve(PO_HOST_SERVICES_CONTRACT)!.register(owner('a'), {
      packageName: 'test',
      async activate(activation) {
        await Promise.resolve();
        observed.push(generationContext.current(), activation.scope.resolve(PO_HOST_SERVICES_CONTRACT));
        for (const mode of ['follow', 'followLeased', 'followDeferredDestructive'] as const) {
          activation.scope[mode]!(PO_HOST_SERVICES_CONTRACT, () => {
            observed.push('unexpected');
          });
        }
        retained = activation.host.context.configurationChanged!;
        signal = activation.signal;
      },
    });
    await registry.reconcile();
    expect(observed).toEqual([
      expect.objectContaining({ kind: 'activation', ownerGenerationId: gate.generationId }),
      undefined,
    ]);
    retained();
    gate.revoke();
    expect(signal.aborted).toBe(true);
    expect(retained).toThrow('Host activation ended.');
    expect(read).toHaveBeenCalledOnce();
    await registry.close();
  },
);

it('keeps an elected binding alive through a request borrow, then retires it before the next owner mounts', async () => {
  let provider!: PoProviderGate;
  const events: string[] = [];
  const registry = createHostServicesRegistry({
    ...options,
    open: async (name, metadata) => ({
      ...(await options.open(name, metadata)),
      provide: async (_, __, gate) => {
        provider = gate!;
        return async () => void events.push('withdraw');
      },
    }),
  });
  registry.register(owner('b'), {
    packageName: 'test',
    async activate({ provide }) {
      await provide({ name: 'test/borrow', scope: 'host' }, {});
    },
  });
  await registry.reconcile();
  const request = makeGenerationGate().admitRequest()!;
  expect(request.run(() => provider.admitBorrow())).toBe(true);
  registry.register(owner('a'), {
    packageName: 'test',
    activate() {
      events.push('mount');
    },
  });
  await vi.waitFor(() => expect(provider.open).toBe(false));
  expect(events).toEqual([]);
  request.release();
  await registry.reconcile();
  expect(events).toEqual(['withdraw', 'mount']);
  await registry.close();
});

it('keeps destructive followers pinned until the old borrow drains and skips superseded providers', async () => {
  const host = await PoServerScope.open('host');
  const site = host.openActivationSite({
    owner: { kind: 'package', packageName: 'producer', origin: 'unknown' },
    contracts: [],
  });
  const tag = { name: 'test/handoff', scope: 'host' } as const;
  const gate = makeGenerationGate();
  const request = makeGenerationGate().admitRequest()!;
  try {
    await site.provide(tag, 'one', gate);
    const events: string[] = [];
    const track = (lane: string) => (value: unknown) => {
      events.push(lane + '+' + String(value));
      return () => {
        events.push(lane + '-' + String(value));
      };
    };
    const view = host.service();
    view.followLeased!(tag, track('sync'));
    const stop = view.followDeferredDestructive!(tag, track('async'));
    request.run(() => host.resolve(tag));
    expect(gate.borrowLeaseCount).toBe(1);
    await site.provide(tag, 'two', makeGenerationGate());
    await site.provide(tag, 'three', makeGenerationGate());
    expect(events).toEqual(['sync+one', 'async+one', 'sync-one', 'sync+two', 'sync-two', 'sync+three']);
    request.release();
    await vi.waitFor(() => expect(events.slice(-2)).toEqual(['async-one', 'async+three']));
    stop();
    stop();
    expect(events.slice(-2)).toEqual(['async+three', 'async-three']);
  } finally {
    request.release();
    await site.dispose();
    await host.dispose();
  }
});

it('replaces two host offers without invalidating the shared registry snapshot', async () => {
  const scope = await PoServerScope.open('host');
  const host = createPoServerHost({ scope: 'host', context: { scope: 'host', onNotice() {} } });
  const registry = createHostServicesRegistry({
    ...options,
    identify: () => 'a',
    cellFactory: scope.transactionFactory(),
  });
  const active = new Set<string>();
  const offers = (version: string) =>
    ['one', 'two'].map((packageName) =>
      scopePlugin(
        packageName,
        (service, owner) => {
          service.resolve(PO_HOST_SERVICES_CONTRACT)!.register(owner, {
            packageName,
            activate() {
              active.add(packageName + version);
              return () => void active.delete(packageName + version);
            },
          });
        },
        { level: 'host' },
      ),
    );
  try {
    await scope.serve({ host, platform: createNodePlatform() });
    await scope.bind(PO_HOST_SERVICES_CONTRACT, registry);
    await scope.install(offers('1'));
    await registry.reconcile();
    expect(active).toEqual(new Set(['one1', 'two1']));
    await scope.reload(offers('2'), { swap: 'replace' });
    await registry.reconcile();
    expect(active).toEqual(new Set(['one2', 'two2']));
  } finally {
    await scope.dispose();
    await registry.close();
    host.dispose();
  }
});
