import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import type { ObjectiveBook } from '../objectiveBook/type';

/** The first thing still missing, in setup order. Trust comes last, so nothing acts before its line and objective exist. */
export type TeamNextStep = 'fix-line' | 'assign' | 'add-objective' | 'trust' | 'none';

export interface TeamSeat {
  readonly positionId: string;
  readonly title: string;
  readonly holder: 'vacant' | 'not-trusted' | 'trusted';
  readonly supervisor: string;
  readonly objectives: number;
  readonly next: TeamNextStep;
}

export interface TeamStatus {
  readonly ready: boolean;
  readonly positions: readonly TeamSeat[];
}

/** Works out progress from what is saved, so an interrupted setup resumes without a record of its own. */
export async function teamStatus(
  book: Pick<ObjectiveBook, 'list'>,
  positions: PoPositionsService,
  workspaceId: string,
): Promise<TeamStatus> {
  const objectives = await book.list();
  const seat = (position: PoPosition): TeamSeat => {
    const { steps, endedBy } = positions.route(position.id);
    const owned = objectives.filter(
      ({ key, retired }) => !retired && key.ownerType === 'position' && key.ownerId === position.id,
    ).length;
    const holder = position.holderSessionId === undefined ? 'vacant' : position.tenureOpen ? 'trusted' : 'not-trusted';
    const next = (): TeamNextStep => {
      if (endedBy === 'cycle' || endedBy === 'unavailable') return 'fix-line';
      if (holder === 'vacant') return 'assign';
      if (owned === 0) return 'add-objective';
      return holder === 'trusted' ? 'none' : 'trust';
    };
    return {
      positionId: position.id,
      title: position.title,
      holder,
      supervisor: steps[0] === undefined ? 'owner' : (steps[0].positionId ?? 'coordinator'),
      objectives: owned,
      next: next(),
    };
  };
  const seats = positions
    .list()
    .filter((position) => position.workspaceId === workspaceId)
    .map(seat);
  return { ready: seats.length > 0 && seats.every(({ next }) => next === 'none'), positions: seats };
}
