import { PO_LEGACY_BLOCKER_SOURCE_SERVICE, type PoLegacyBlockerSourceService } from '@agimon-ai/po-core/hubChannel';

import type { BlockerDesk } from '../blockerDesk/type';

/** What other packages may see and do with blockers. Session ids, questions and answers stay here. */
export function createLegacyBlockerSource(desk: BlockerDesk): PoLegacyBlockerSourceService {
  return {
    async open() {
      const sourceRevision = desk.revision;
      const records = await desk.open();
      return {
        coverage: {
          sourceId: PO_LEGACY_BLOCKER_SOURCE_SERVICE,
          state: sourceRevision === desk.revision ? 'ready' : 'partial',
          sourceRevision,
        },
        records: records.map(({ id, revision, author, blocker, objective, createdAt, lastSend }) => ({
          id,
          revision,
          ...(author ? { positionId: author.positionId } : {}),
          action: blocker.action,
          ...(blocker.impact === undefined ? {} : { impact: blocker.impact }),
          decision: blocker.decision,
          ...(objective ? { objective } : {}),
          createdAt,
          waitingFor: lastSend?.revision !== revision ? 'nobody' : lastSend.asked ? 'position' : 'owner',
        })),
      };
    },
    closeObjective: (objective) => desk.closeObjective(objective),
    onChanged: (listener) => desk.onChanged(listener),
  };
}
