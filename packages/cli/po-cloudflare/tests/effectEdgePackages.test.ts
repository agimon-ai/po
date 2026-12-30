import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { loadServerPackages, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

const log: string[] = [];
const root = defineRoot(
  Effect.acquireRelease(
    Effect.sync(() => log.push('up')),
    () => Effect.sync(() => log.push('down')),
  ),
);
const plugin = defineEffectServerPlugin({ name: '@test/ping', session: { roots: [root], contributions: {} } });

vi.mock(import('@agimon-ai/po-core/serverPlugin'), async (original) => {
  const core = await original();
  return { ...core, loadServerPackages: vi.fn(core.loadServerPackages) };
});

vi.mock('virtual:po-server-packages', () => ({
  default: {
    '@test/ping': async () => ({ default: plugin }),
    '@agimon-ai/po-audit-trail': async () => ({
      default: defineEffectServerPlugin({
        name: '@agimon-ai/po-audit-trail',
        host: { roots: [root], contributions: {} },
        session: { roots: [defineRoot(Effect.void)], contributions: {} },
      }),
    }),
    ...Object.fromEntries(
      ['db', 'help', 'space', 'codemode', 'mode', 'voice', 'workflow'].map((name) => {
        const id = '@agimon-ai/po-' + name;
        return [
          id,
          async () => ({ default: defineEffectServerPlugin({ name: id, session: { roots: [], contributions: {} } }) }),
        ];
      }),
    ),
  },
  contentRevisions: {},
  localePacks: {},
  packageLocales: {},
}));

const { EDGE_PACKAGE_ENTRIES, loadEdgePackages } = await import('../src/composition/serverPackages');

describe('loadEdgePackages', () => {
  it('keeps the audit session root without starting the host retention loop in each session object', async () => {
    const packages = await loadEdgePackages(
      'session',
      vi.fn(),
      EDGE_PACKAGE_ENTRIES.filter((entry) => entry.packageName === '@agimon-ai/po-audit-trail'),
    );
    expect(packages).toHaveLength(1);
    expect(packages[0]!.plugin.session?.roots).toHaveLength(1);
    expect(packages[0]!.plugin.host).toBeUndefined();
  });
  it.each(['owner', 'host', 'session'] as const)(
    'attests only static protected and participant sources for %s',
    async (level) => {
      const packages = await loadEdgePackages(level, vi.fn(), EDGE_PACKAGE_ENTRIES);
      expect(packages.map(({ plugin }) => plugin.name)).toContain('@agimon-ai/po-db');
      const options = vi.mocked(loadServerPackages).mock.lastCall![1];
      const sources = (...names: string[]) =>
        new Map(
          names.map((name) => {
            const module = '@agimon-ai/po-' + name;
            return [module, { module, url: module }];
          }),
        );
      expect(options.trustedStorageSources).toEqual(sources('db'));
      expect(options.trustedParticipantSources).toEqual(
        sources('help', 'space', 'codemode', 'mode', 'voice', 'workflow'),
      );
    },
  );

  it('rejects a redirected or duplicated protected database declaration', async () => {
    const db = EDGE_PACKAGE_ENTRIES.find(({ packageName }) => packageName === '@agimon-ai/po-db')!;
    for (const entries of [[{ ...db, url: '@test/ping' }], [db, db]]) {
      await expect(loadEdgePackages('host', vi.fn(), entries)).rejects.toThrow('Unverified protected package source');
    }
  });

  it('loads a composed Effect plugin that mounts in the session scope and closes its roots with it', async () => {
    const notices = vi.fn();
    const packages = await loadEdgePackages(
      'session',
      notices,
      EDGE_PACKAGE_ENTRIES.filter((entry) => entry.packageName === '@test/ping'),
    );
    expect(packages.map((loaded) => loaded.declaration.packageName)).toEqual(['@test/ping']);
    expect(packages[0]!.plugin).toBe(plugin);
    const scope = await PoServerScope.open('session');
    try {
      expect(await scope.install(packages)).toEqual(['@test/ping']);
      expect(log).toEqual(['up']);
    } finally {
      await scope.dispose();
    }
    expect(log).toEqual(['up', 'down']);
    expect(notices).not.toHaveBeenCalled();
  });
});
