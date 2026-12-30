import type { PoLegacyBlockerSourceService, PoPositionBlocker } from '@agimon-ai/po-core/hubChannel';
import { expect, it, vi } from 'vitest';

import { createPositionBlockers } from '../../src/services/positionBlockers';

it('follows the current feedback source without conflating matching IDs or treating absence as empty', async () => {
  const record: PoPositionBlocker = {
    id: 'same',
    revision: 1,
    createdAt: 1,
    action: 'publish',
    decision: 'approve?',
    waitingFor: 'owner',
  };
  const objective = { ownerType: 'workspace' as const, ownerId: 'workspace', objectiveId: 'release' };
  const detach = vi.fn(async () => 1);
  const close = vi.fn(async () => 2);
  const stopLegacy = vi.fn();
  const stopOperational = vi.fn();
  let legacy: PoLegacyBlockerSourceService | undefined;
  const service = createPositionBlockers({
    operational: { open: async () => [record], closeObjective: detach, onChanged: () => stopOperational },
    legacy: () => legacy,
    onLegacyChanged: () => stopLegacy,
  });
  const stop = service.onChanged(vi.fn());
  expect(await service.snapshot()).toMatchObject({
    legacyCoverage: { state: 'unavailable' },
    records: [{ id: 'operational:same' }],
  });
  expect(await service.closeObjective(objective)).toBe(1);
  legacy = {
    open: async () => ({ coverage: { sourceId: 'feedback', state: 'ready', sourceRevision: 1 }, records: [record] }),
    closeObjective: close,
    onChanged: () => stopLegacy,
  };
  expect(await service.snapshot()).toMatchObject({
    legacyCoverage: { state: 'ready' },
    records: [{ id: 'operational:same' }, { id: 'legacy:same' }],
  });
  expect(await service.closeObjective(objective)).toBe(3);
  expect(detach).toHaveBeenCalledWith(objective);
  expect(close).toHaveBeenCalledWith(objective);
  const pending = service.open();
  legacy = undefined;
  expect(await pending).toEqual([{ ...record, id: 'operational:same' }]);
  stop();
  expect(stopLegacy).toHaveBeenCalledOnce();
  expect(stopOperational).toHaveBeenCalledOnce();
});
