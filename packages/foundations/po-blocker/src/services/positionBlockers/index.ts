import { PO_LEGACY_BLOCKER_SOURCE_SERVICE, type PoPositionBlockerObjective } from '@agimon-ai/po-core/hubChannel';

import type { PositionBlockerOptions, PositionBlockers } from './type';

export function createPositionBlockers({
  legacy,
  operational,
  onLegacyChanged,
}: PositionBlockerOptions): PositionBlockers {
  async function snapshot() {
    const source = legacy();
    const [records, feedback] = await Promise.all([operational.open(), source?.open()]);
    const current = source === legacy() ? feedback : undefined;
    return {
      legacyCoverage: current?.coverage ?? {
        sourceId: PO_LEGACY_BLOCKER_SOURCE_SERVICE,
        state: 'unavailable' as const,
        sourceRevision: null,
      },
      records: [
        ...records.map((record) => ({ ...record, id: 'operational:' + record.id })),
        ...(current?.records ?? []).map((record) => ({ ...record, id: 'legacy:' + record.id })),
      ],
    };
  }

  return {
    snapshot,
    open: async () => (await snapshot()).records,
    async closeObjective(objective: PoPositionBlockerObjective) {
      const detached = await operational.closeObjective(objective);
      return detached + ((await legacy()?.closeObjective(objective)) ?? 0);
    },
    onChanged(listener: () => void) {
      const stopOperational = operational.onChanged(listener);
      const stopLegacy = onLegacyChanged(listener);
      return () => {
        stopOperational();
        stopLegacy();
      };
    },
  };
}
