import type {
  PoPositionBlockersService,
  PoPositionResult,
  PoPositionResultsService,
  PoPositionsService,
} from '@agimon-ai/po-core/hubChannel';

import { createDutyLoop } from './dutyLoop';
import { readBlockers, type TeamNumber, type TeamRow, teamRows } from './team';
import type { ObjectiveBook } from './type';

/** A burst of results redraws the chart once. */
const SETTLE = 2_000;

/** The one that needs a look first: falling, then without a number, then not met yet. */
function shownObjective(objectives: readonly TeamNumber[]): TeamNumber | undefined {
  return (
    objectives.find(({ movement, met }) => movement === 'falling' && !met) ??
    objectives.find(({ state }) => state !== 'known') ??
    objectives.find(({ met }) => !met) ??
    objectives[0]
  );
}

export function positionResult({ positionId, health, objectives, blockers }: TeamRow): PoPositionResult | undefined {
  const shown = shownObjective(objectives);
  // Without an objective, only a blocker is worth saying.
  if (!shown) return health === 'blocked' ? { positionId, health } : undefined;
  const { measure, unit, target, value } = shown;
  // Like daily reviews, distinguish missing readings from a blocker on this exact objective revision.
  const blocked = blockers.flatMap(({ objective, objectives }) => objectives ?? (objective ? [objective] : []));
  const measurementUnavailable = objectives.filter(
    ({ state, key, revision }) =>
      state !== 'known' &&
      !blocked.some(
        (ref) =>
          ref.ownerType === key.ownerType &&
          ref.ownerId === key.ownerId &&
          ref.objectiveId === key.objectiveId &&
          ref.revision === revision,
      ),
  ).length;
  return {
    positionId,
    health,
    ...(measurementUnavailable ? { measurementUnavailable } : {}),
    objective: { measure, unit, target, ...(value === undefined ? {} : { value }) },
    ...(objectives.length > 1 ? { more: objectives.length - 1 } : {}),
  };
}

export interface PositionResultsOptions {
  readonly book: Pick<ObjectiveBook, 'list' | 'status' | 'onChanged'>;
  readonly positions: () => Pick<PoPositionsService, 'list'> | undefined;
  readonly blockers: () => PoPositionBlockersService | undefined;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

/** Keeps what the org chart cards show. It looks again after a change and when a period ends, with no model. */
export function createPositionResults(options: PositionResultsOptions) {
  const { book } = options;
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void>();
  let results: readonly PoPositionResult[] | undefined;

  const loop = createDutyLoop({
    now,
    onError(error) {
      results = undefined;
      options.onError(error);
    },
    async pass(stopped) {
      const rows = await teamRows(
        book,
        options.positions()?.list() ?? [],
        await readBlockers(options.blockers()),
        now(),
      );
      if (stopped()) return undefined;
      const next = rows.flatMap((row) => positionResult(row) ?? []);
      const same = JSON.stringify(next) === JSON.stringify(results);
      results = next;
      if (!same) for (const listener of listeners) listener();
      const ends = rows
        .flatMap(({ objectives }) => objectives.map(({ period }) => period.end))
        .filter((end) => end > now());
      return ends.length === 0 ? undefined : Math.min(...ends);
    },
  });
  const changed = () => loop.soon(SETTLE);
  const stopBook = book.onChanged(changed);
  loop.request();

  const service: PoPositionResultsService = {
    async read() {
      await loop.idle();
      if (!results) throw new Error('Objective numbers are unavailable.');
      return results;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    service,
    idle: loop.idle,
    /** Looks again after the chart or the blockers change. The returned function stops following them. */
    follow(source: { onChanged(listener: () => void): () => void }): () => void {
      const stop = source.onChanged(changed);
      loop.request();
      return () => {
        stop();
        changed();
      };
    },
    dispose() {
      loop.dispose();
      stopBook();
      listeners.clear();
    },
  };
}
