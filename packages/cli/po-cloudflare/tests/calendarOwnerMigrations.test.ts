import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { expect, it, vi } from 'vitest';

vi.mock('virtual:po-server-packages', () => ({
  default: {
    '@agimon-ai/po-calendar': Object.assign(() => import('@agimon-ai/po-calendar/extensions/server'), {
      migrations: {
        version: 1,
        dist: './dist/extensions/migrations.mjs',
        namespaces: [{ prefix: sanitizePluginDbPrefix('@agimon-ai/po-calendar'), dialects: ['sqlite', 'postgres'] }],
      },
      loadMigrations: vi.fn(),
    }),
  },
  contentRevisions: {},
  localePacks: {},
  packageLocales: {},
}));

const { loadEdgePackages } = await import('../src/composition/serverPackages');

it('keeps Calendar migrations on the session host but not the isolated owner authority', async () => {
  const [owner] = await loadEdgePackages('owner', vi.fn());
  expect(owner!.declaration.packageName).toBe('@agimon-ai/po-calendar');
  expect(owner!.declaration.migrations).toBeUndefined();
  for (const scope of ['host', 'session'] as const) {
    const [loaded] = await loadEdgePackages(scope, vi.fn());
    expect(loaded!.declaration.migrations?.namespaces[0]!.prefix).toBe(
      sanitizePluginDbPrefix('@agimon-ai/po-calendar'),
    );
  }
});
