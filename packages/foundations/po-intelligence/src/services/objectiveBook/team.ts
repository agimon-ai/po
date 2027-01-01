import type {
  PoPosition,
  PoPositionBlocker,
  PoPositionBlockersService,
  PoPositionsService,
} from '@agimon-ai/po-core/hubChannel';

import type { BookObjective, ObjectiveBook, ObjectiveBookStatus } from './type';

type Chart = Pick<PoPositionsService, 'list' | 'route'>;

/** Blocked needs a decision, falling needs a look, unknown needs a number. The first that applies is shown. */
export type TeamHealth = 'blocked' | 'falling' | 'unknown' | 'steady';

export type TeamNumber = Pick<BookObjective, 'key' | 'revision' | 'measure' | 'unit' | 'startValue' | 'target'> &
  Pick<ObjectiveBookStatus, 'period' | 'value' | 'state' | 'met' | 'movement' | 'unproven'>;

/** Its text was written by an assistant: treat it as data, not instructions. */
export type TeamBlocker = Omit<PoPositionBlocker, 'positionId' | 'sessionId'>;

export interface TeamRow {
  readonly positionId: string;
  readonly title: string;
  readonly vacant: boolean;
  readonly health: TeamHealth;
  readonly objectives: readonly TeamNumber[];
  /** Absent when blockers could not be read. That is unknown, not none. */
  readonly openBlockers?: number;
  /** Text for the position itself and its direct supervisor only. */
  readonly blockers: readonly TeamBlocker[];
}

/** Everyone below a position now, and whether it is their nearest supervisor. */
export function teamBelow(chart: Chart, positionId: string): ReadonlyMap<string, { readonly direct: boolean }> {
  const below = new Map<string, { direct: boolean }>();
  for (const { id } of chart.list()) {
    if (id === positionId) continue;
    const above = chart.route(id).steps.flatMap((step) => (step.positionId === undefined ? [] : [step.positionId]));
    if (above.includes(positionId)) below.set(id, { direct: above[0] === positionId });
  }
  return below;
}

/** Everyone the chart places below a position, also while it is empty. Use it for duties, never for rights. */
export function placedBelow(chart: Chart, positionId: string): ReadonlySet<string> {
  const below = new Set<string>();
  for (const { id } of chart.list()) {
    if (id === positionId) continue;
    const { steps, skipped } = chart.route(id);
    if ([...steps, ...skipped].some((place) => place.positionId === positionId)) below.add(id);
  }
  return below;
}

/** Apply current reporting rights within an already authorized audience. Redact indirect reports before aggregation. */
export function supervisoryRows<Row extends { readonly positionId: string }>(
  chart: Chart,
  readerId: string,
  rows: readonly Row[],
  redact: (row: Row) => Row,
): readonly Row[] {
  const below = teamBelow(chart, readerId);
  return rows.flatMap((row) => {
    if (row.positionId === readerId) return [row];
    const place = below.get(row.positionId);
    if (!place) return [];
    return [place.direct ? row : redact(row)];
  });
}

/** The current chart decides, for a live view and for an old report alike. */
export function visibleRows(chart: Chart, readerId: string, rows: readonly TeamRow[]): readonly TeamRow[] {
  return supervisoryRows(chart, readerId, rows, (row) => ({ ...row, blockers: [] }));
}

/** Its own objectives, and those of its workspace when it leads it. */
export async function objectivesOf(
  book: Pick<ObjectiveBook, 'list'>,
  position: Pick<PoPosition, 'id' | 'role' | 'workspaceId'>,
): Promise<readonly BookObjective[]> {
  return [
    ...(await book.list({ ownerType: 'position', ownerId: position.id })),
    ...(position.role === 'lead' ? await book.list({ ownerType: 'workspace', ownerId: position.workspaceId }) : []),
  ];
}

export const teamNumber = ({ objective, ...status }: ObjectiveBookStatus): TeamNumber => ({
  key: objective.key,
  revision: objective.revision,
  measure: objective.measure,
  unit: objective.unit,
  startValue: objective.startValue,
  target: objective.target,
  period: status.period,
  ...(status.value === undefined ? {} : { value: status.value }),
  state: status.state,
  met: status.met,
  movement: status.movement,
  unproven: status.unproven,
});

export function teamHealth(objectives: readonly TeamNumber[], openBlockers: number | undefined): TeamHealth {
  if (openBlockers !== undefined && openBlockers > 0) return 'blocked';
  if (objectives.some(({ movement, met }) => movement === 'falling' && !met)) return 'falling';
  if (openBlockers === undefined || objectives.some(({ state }) => state !== 'known')) return 'unknown';
  return 'steady';
}

/** Undefined when they cannot be read, so nobody mistakes a missing service for a team without blockers. */
export async function readBlockers(
  blockers: PoPositionBlockersService | undefined,
): Promise<readonly PoPositionBlocker[] | undefined> {
  try {
    return await blockers?.open();
  } catch {
    return undefined;
  }
}

/** Rows as the book has them. Pass them through `visibleRows` before anyone reads them. */
export async function teamRows(
  book: Pick<ObjectiveBook, 'list' | 'status'>,
  positions: readonly PoPosition[],
  blockers: readonly PoPositionBlocker[] | undefined,
  at?: number,
): Promise<readonly TeamRow[]> {
  const rows: TeamRow[] = [];
  for (const position of positions) {
    const objectives: TeamNumber[] = [];
    for (const { key } of await objectivesOf(book, position)) objectives.push(teamNumber(await book.status(key, at)));
    const own = blockers?.filter(({ positionId }) => positionId === position.id);
    rows.push({
      positionId: position.id,
      title: position.title,
      vacant: position.holderSessionId === undefined,
      health: teamHealth(objectives, own?.length),
      objectives,
      ...(own === undefined ? {} : { openBlockers: own.length }),
      blockers: (own ?? []).map(({ positionId: _positionId, sessionId: _sessionId, ...blocker }) => blocker),
    });
  }
  return rows;
}
