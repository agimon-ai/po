import { expect, it, vi } from 'vitest';

import {
  PO_LEGACY_BLOCKER_SOURCE_CONTRACT,
  PO_OPERATIONAL_BLOCKERS_CONTRACT,
  PO_POSITION_BLOCKERS_CONTRACT,
  type PoLegacyBlockerSourceService,
  type PoPositionBlockersService,
} from '../../src/schemas/positionBlockers';
import { PoServerScope } from '../../src/server/serverScope';
import { scopePlugin } from '../support/effectPlugin';

it('keeps the original position projection independent of optional legacy provider generations', async () => {
  const scope = await PoServerScope.open('host');
  const projection: PoPositionBlockersService = {
    open: async () => [],
    closeObjective: async () => 0,
    onChanged: () => () => {},
  };
  const disposed: number[] = [];
  const provider = (generation: number) =>
    scopePlugin(
      'feedback',
      async (owner) => {
        const source: PoLegacyBlockerSourceService = {
          ...projection,
          open: async () => ({
            coverage: { sourceId: 'legacy', state: 'ready', sourceRevision: generation },
            records: await projection.open(),
          }),
          onChanged: () => () => disposed.push(generation),
        };
        return owner.provide(PO_LEGACY_BLOCKER_SOURCE_CONTRACT, source);
      },
      { level: 'host' },
    );
  try {
    expect(PO_POSITION_BLOCKERS_CONTRACT.name).toBe('po/position-blockers');
    await scope.install([
      scopePlugin(
        'projection',
        async (owner) => {
          await owner.provide(PO_POSITION_BLOCKERS_CONTRACT, projection);
          return owner.follow(PO_LEGACY_BLOCKER_SOURCE_CONTRACT, (source) => source.onChanged(() => {}));
        },
        { level: 'host' },
      ),
    ]);
    expect(scope.resolve(PO_LEGACY_BLOCKER_SOURCE_CONTRACT)).toBeUndefined();
    await scope.install([provider(1)]);
    const legacy = scope.resolve(PO_LEGACY_BLOCKER_SOURCE_CONTRACT);
    expect((await legacy?.open())?.coverage.sourceRevision).toBe(1);
    expect(await legacy?.closeObjective({ ownerType: 'workspace', ownerId: 'w', objectiveId: 'o' })).toBe(0);
    await scope.uninstall(['feedback']);
    expect(disposed).toEqual([1]);
    await scope.install([provider(2)]);
    expect(scope.resolve(PO_POSITION_BLOCKERS_CONTRACT)).toBe(projection);
    expect(await scope.resolve(PO_POSITION_BLOCKERS_CONTRACT)?.open()).toEqual([]);
  } finally {
    await scope.dispose();
  }
  expect(disposed).toEqual([1, 2]);
});

it('binds operational reads with coverage independently of legacy feedback and unpublishes on disposal', async () => {
  const scope = await PoServerScope.open('host');
  try {
    await scope.install([
      scopePlugin(
        'operational',
        (owner) =>
          owner.provide(PO_OPERATIONAL_BLOCKERS_CONTRACT, {
            report: vi.fn(),
            mutate: vi.fn(),
            history: vi.fn(),
            onChanged: vi.fn(),
            list: async ({ authorityPartition }) => ({
              records: [],
              coverage:
                authorityPartition === 'known'
                  ? { sourceId: 'blockers', state: 'ready', sourceRevision: 0 }
                  : { sourceId: 'blockers', state: 'unavailable', sourceRevision: null },
            }),
          }),
        { level: 'host' },
      ),
    ]);
    const service = scope.resolve(PO_OPERATIONAL_BLOCKERS_CONTRACT);
    expect((await service?.list({ authorityPartition: 'known', limit: 1 }))?.coverage).toMatchObject({
      state: 'ready',
      sourceRevision: 0,
    });
    expect((await service?.list({ authorityPartition: 'unknown', limit: 1 }))?.coverage).toMatchObject({
      state: 'unavailable',
      sourceRevision: null,
    });
    await scope.uninstall(['operational']);
    expect(scope.resolve(PO_OPERATIONAL_BLOCKERS_CONTRACT)).toBeUndefined();
  } finally {
    await scope.dispose();
  }
});
