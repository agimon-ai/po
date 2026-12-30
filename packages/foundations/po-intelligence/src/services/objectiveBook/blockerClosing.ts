import type { PoPositionBlockersService } from '@agimon-ai/po-core/hubChannel';

import { createDutyLoop } from './dutyLoop';
import { keyText } from './rows';
import type { ObjectiveBook } from './type';

export interface BlockerClosingOptions {
  readonly book: Pick<ObjectiveBook, 'read' | 'onChanged'>;
  readonly blockers: PoPositionBlockersService;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

/**
 * Ends blockers whose objective was retired. It compares what is saved, so a retirement while either side was away is
 * noticed on the next look. A changed objective keeps its blockers, and an unknown one is left for a person.
 */
export function createBlockerClosing({ book, blockers, onError, now = Date.now }: BlockerClosingOptions) {
  const loop = createDutyLoop({
    onError,
    now,
    async pass(stopped) {
      const held = new Map(
        (await blockers.open()).flatMap(({ objective, objectives }) =>
          (objectives ?? (objective ? [objective] : [])).map((item) => [keyText(item), item] as const),
        ),
      );
      for (const { ownerType, ownerId, objectiveId } of held.values()) {
        if (stopped()) return undefined;
        const key = { ownerType, ownerId, objectiveId };
        if ((await book.read(key))?.retired) await blockers.closeObjective(key);
      }
      return undefined;
    },
  });
  const stopBook = book.onChanged(loop.request);
  const stopBlockers = blockers.onChanged(loop.request);
  loop.request();
  return {
    idle: loop.idle,
    dispose() {
      loop.dispose();
      stopBook();
      stopBlockers();
    },
  };
}
