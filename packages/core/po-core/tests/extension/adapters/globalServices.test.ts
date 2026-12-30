import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { defineRoot } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import type { PoHostContribution } from '../../../src/schemas/hostServices';
import { PO_HOST_SERVICES_CONTRACT } from '../../../src/schemas/hostServices';
import type { PoApiScope } from '../../../src/schemas/packageApi';
import type { PoServerHostService } from '../../../src/schemas/serverPlugin';
import { defineServiceContract, type PoServerScopeService } from '../../../src/schemas/serverScope';
import { PoServerScope } from '../../../src/server/serverScope';
import { createHostServicesRegistry } from '../../../src/services/hostServices';
import { createPoServerHost } from '../../../src/services/serverHost';

const catalog = defineServiceContract<{ owner: string }>('test/catalog', { scope: 'host' });

function owner(id: string, scope: PoApiScope = 'workspace'): PoServerHostService {
  return { scope, context: { id } } as unknown as PoServerHostService;
}

function setup(ranks: Record<string, number | undefined>, refuse = new Set<string>()) {
  const log: string[] = [];
  const notices: string[] = [];
  const registry = createHostServicesRegistry({
    identify: (host) => (host.context as unknown as { id: string }).id,
    rank: (id) => ranks[id],
    onNotice: (message) => notices.push(message),
    onOwnersChanged: (name, id) => log.push(`owner ${name} ${id ?? '-'}`),
    async open(name) {
      log.push(`open ${name}`);
      return {
        scope: {} as PoServerScopeService,
        host: {
          context: {} as PoServerHostService['context'],
          registerApi: (api) => ({
            mounted: !refuse.has(api.basePath),
            dispose: () => log.push(`unmount ${api.basePath}`),
          }),
        },
        async provide(contract) {
          log.push(`bind ${contract.name}`);
          return async () => void log.push(`withdraw ${contract.name}`);
        },
        dispose: async () => void log.push(`close ${name}`),
      };
    },
  });
  const contribution = (id: string, basePath = '/api/plugins/a'): PoHostContribution => ({
    packageName: 'a',
    async activate({ host, provide, signal }) {
      log.push(`activate ${id}`);
      host.registerApi({ basePath } as never);
      await provide(catalog, { owner: id });
      return async () => void log.push(`cleanup ${id} aborted=${String(signal.aborted)}`);
    },
  });
  return { registry, log, notices, contribution };
}

describe('createHostServicesRegistry', () => {
  it('retains the registering package origin through a workspace mirror and host election', async () => {
    const hostScope = await PoServerScope.open('host');
    const workspace = await PoServerScope.open('workspace', hostScope);
    const host = createPoServerHost({
      scope: 'workspace',
      context: { scope: 'workspace', workspaceId: 'w', cwd: '/repo', onNotice: () => {} },
    });
    const registry = createHostServicesRegistry({
      identify: () => 'w',
      rank: () => 0,
      onNotice: (message) => {
        throw new Error(message);
      },
      async open(_name, metadata) {
        return {
          scope: hostScope.service(),
          host,
          provide: (contract, value) => hostScope.bind(contract, value, metadata),
          dispose: async () => undefined,
        };
      },
    });
    try {
      await hostScope.bind(PO_HOST_SERVICES_CONTRACT, registry);
      await workspace.serve({ host, platform: createNodePlatform() });
      await workspace.install([
        {
          declaration: {
            packageName: 'original',
            entry: './entry.ts',
            module: '/private/build.mjs',
            scopes: ['workspace'],
            owners: [],
            required: false,
            origin: 'personal',
          },
          plugin: defineEffectServerPlugin({
            name: 'original',
            provides: { host: [catalog] },
            workspace: {
              roots: [
                defineRoot(
                  Effect.gen(function* () {
                    const services = yield* PO_HOST_SERVICES_CONTRACT;
                    const withdraw = services.register(host, {
                      packageName: 'original',
                      activate: async ({ provide }) => {
                        await provide(catalog, { owner: 'secret' });
                      },
                    });
                    yield* Effect.addFinalizer(() => Effect.sync(withdraw));
                  }),
                  { inject: [PO_HOST_SERVICES_CONTRACT] },
                ),
              ],
              contributions: {},
            },
          }),
        },
      ]);
      await registry.reconcile();
      expect(workspace.snapshot().services.find((service) => service.name === catalog.name)).toMatchObject({
        scope: { id: hostScope.label },
        owner: { kind: 'package', packageName: 'original', origin: 'personal' },
        public: true,
      });
      expect(workspace.snapshot().packages.find((entry) => entry.owner.packageName === 'original')?.web).toBeNull();
      await workspace.install([
        {
          declaration: {
            packageName: 'web',
            entry: './web.ts',
            module: '/private/web.mjs',
            scopes: ['workspace'],
            owners: [],
            required: false,
            webMetadata: {
              version: 1,
              slots: [{ name: 'test-slot', scope: 'workspace', kind: 'data' }],
              fills: [],
              diagnostics: [],
            },
          },
          plugin: defineEffectServerPlugin({ name: 'web', workspace: { roots: [], contributions: {} } }),
        },
      ]);
      const detached = workspace.snapshot();
      const web = detached.packages.find((entry) => entry.owner.packageName === 'web')!.web!;
      expect(web.slots[0].name).toBe('test-slot');
      web.slots[0].name = 'mutated';
      expect(JSON.stringify(workspace.snapshot())).not.toMatch(/mutated|\/private\/|secret/);
      await workspace.uninstall(['original']);
      await registry.reconcile();
      expect(hostScope.snapshot().services.some((service) => service.name === catalog.name)).toBe(false);
    } finally {
      await hostScope.dispose();
      host.dispose();
    }
  });
  it('projects and detaches structural contract provenance before election', async () => {
    const contract = Object.assign({}, catalog, {
      description: 'Original.',
      _type: { owner: 'carrier' },
      callback: () => {},
    });
    const metadata = {
      owner: { kind: 'package' as const, packageName: 'original', origin: 'personal' as const },
      contracts: [contract],
    };
    let admitted: unknown;
    const registry = createHostServicesRegistry({
      identify: () => 'w',
      rank: () => 0,
      onNotice: (message) => {
        throw new Error(message);
      },
      async open(_name, provenance) {
        admitted = provenance;
        return {
          scope: {} as PoServerScopeService,
          host: { context: {} as PoServerHostService['context'], registerApi: () => ({ dispose: () => {} }) },
          provide: async () => async () => {},
          dispose: async () => {},
        };
      },
    });
    const withdraw = registry.register(owner('w'), { packageName: 'original', activate: async () => {} }, metadata);
    metadata.owner.packageName = 'mutated';
    contract.description = 'mutated';
    await registry.reconcile();
    expect(admitted).toEqual({
      owner: { kind: 'package', packageName: 'original', origin: 'personal' },
      contracts: [{ name: catalog.name, scope: 'host', description: 'Original.' }],
    });
    withdraw();
    await registry.reconcile();
  });

  it('activates the lowest rank and hands off in order when it leaves', async () => {
    const { registry, log, contribution } = setup({ host: 0, ws1: 1 });
    registry.register(owner('ws1'), contribution('ws1'));
    const withdraw = registry.register(owner('host', 'host'), contribution('host'));
    await registry.reconcile();
    expect(registry.owner('a')).toBe('host');

    log.length = 0;
    withdraw();
    await registry.reconcile();
    expect(registry.owner('a')).toBe('ws1');
    expect(log).toEqual([
      'unmount /api/plugins/a',
      'cleanup host aborted=true',
      'withdraw test/catalog',
      'close a',
      'open a',
      'activate ws1',
      'bind test/catalog',
      'owner a ws1',
    ]);
  });

  it('rolls back a refused API and leaves the package unavailable', async () => {
    const { registry, log, notices, contribution } = setup({ ws1: 1 }, new Set(['/api/plugins/a']));
    registry.register(owner('ws1'), contribution('ws1'));
    await registry.reconcile();
    expect(registry.owner('a')).toBeUndefined();
    expect(log).toContain('withdraw test/catalog');
    expect(log).toContain('close a');
    expect(notices.join()).toMatch(/did not mount \/api\/plugins\/a/);
  });

  it('runs the previous build again when a reload replaces it with one that fails, until the owner offers anew', async () => {
    const { registry, notices, contribution } = setup({ ws1: 1 });
    const withdraw = registry.register(owner('ws1'), contribution('ws1'));
    await registry.reconcile();
    // A reload disposes the old build first, which withdraws its offer, then the new build offers.
    withdraw();
    await registry.reconcile();
    expect(registry.owner('a')).toBeUndefined();
    let attempts = 0;
    const broken: PoHostContribution = {
      packageName: 'a',
      async activate() {
        attempts += 1;
        throw new Error('bad build');
      },
    };
    registry.register(owner('ws1'), broken);
    await registry.reconcile();
    expect(registry.owner('a')).toBe('ws1');
    expect(notices.join('\n')).toMatch(/bad build[\s\S]*runs its previous build again/);
    // A later reconcile leaves the failed offer alone; the previous build keeps serving.
    const before = attempts;
    await registry.reconcile();
    expect(attempts).toBe(before);
    expect(registry.owner('a')).toBe('ws1');
    // A fresh offer from the owner is tried.
    registry.register(owner('ws1'), broken);
    await registry.reconcile();
    expect(attempts).toBe(before + 1);
    expect(registry.owner('a')).toBe('ws1');
  });

  it('does not bring back a package its owner withdrew for good', async () => {
    const { registry, log, contribution } = setup({ ws1: 1 });
    const withdraw = registry.register(owner('ws1'), contribution('ws1'));
    await registry.reconcile();
    withdraw();
    await registry.reconcile();
    await registry.reconcile();
    expect(registry.owner('a')).toBeUndefined();
    expect(log.filter((line) => line === 'activate ws1')).toHaveLength(1);
  });

  it('rejects a session owner and ignores an unranked or stale offer', async () => {
    const { registry, contribution } = setup({ ws1: 1, ws2: undefined });
    expect(() => registry.register(owner('s', 'session'), contribution('s'))).toThrow(/session/);
    registry.register(owner('ws2'), contribution('ws2'));
    const stale = registry.register(owner('ws1'), contribution('ws1'));
    registry.register(owner('ws1'), contribution('ws1'));
    await registry.reconcile();
    stale();
    await registry.reconcile();
    expect(registry.owner('a')).toBe('ws1');
  });
});
