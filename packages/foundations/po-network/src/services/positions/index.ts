import type { PoPosition, PoPositionRoute, PoPositionSkip, PoPositionStep } from '@agimon-ai/po-core/hubChannel';

import type { PositionChart, PositionChartFault, PositionWorkspace } from './type';

/** A recorded position, or the seat of a workspace whose coordinator has no position. */
type Seat =
  | { readonly kind: 'position'; readonly position: PoPosition }
  | { readonly kind: 'coordinator'; readonly workspace: PositionWorkspace };

type Next = Seat | Exclude<PoPositionRoute['endedBy'], 'cycle'>;

const seatKey = (seat: Seat): string =>
  seat.kind === 'position' ? `position:${seat.position.id}` : `workspace:${seat.workspace.id}`;

const workspaceOf = (chart: PositionChart, id: string) => chart.workspaces.find((workspace) => workspace.id === id);

function leadOf(chart: PositionChart, workspace: PositionWorkspace): Seat {
  const position = chart.positions.find((entry) => entry.workspaceId === workspace.id && entry.role === 'lead');
  return position ? { kind: 'position', position } : { kind: 'coordinator', workspace };
}

/** Today's structure: the workspace lead, then the workspace it reports to, then Home, then the owner. */
function aboveWorkspace(chart: PositionChart, workspace: PositionWorkspace): Next {
  if (workspace.home) return 'top';
  if (workspace.reportsTo?.suspended) return 'suspended';
  if (workspace.reportsTo) {
    const upstream = workspaceOf(chart, workspace.reportsTo.workspaceId);
    return upstream?.available ? leadOf(chart, upstream) : 'unavailable';
  }
  const home = chart.workspaces.find((entry) => entry.home);
  return home ? leadOf(chart, home) : 'top';
}

function above(chart: PositionChart, seat: Seat): Next {
  if (seat.kind === 'coordinator') return aboveWorkspace(chart, seat.workspace);
  const { position } = seat;
  if (position.lineSuspended) return 'suspended';
  if (position.reportsTo !== undefined) {
    const supervisor = chart.positions.find((entry) => entry.id === position.reportsTo);
    return supervisor ? { kind: 'position', position: supervisor } : 'unavailable';
  }
  const workspace = workspaceOf(chart, position.workspaceId);
  if (!workspace?.available) return 'unavailable';
  return position.role === 'member' ? leadOf(chart, workspace) : aboveWorkspace(chart, workspace);
}

function occupant(chart: PositionChart, seat: Seat): PoPositionStep | undefined {
  const position = seat.kind === 'position' ? seat.position : undefined;
  const workspaceId = seat.kind === 'position' ? seat.position.workspaceId : seat.workspace.id;
  const sessionId =
    seat.kind === 'coordinator'
      ? seat.workspace.coordinatorSessionId
      : seat.position.tenureOpen
        ? seat.position.holderSessionId
        : undefined;
  if (sessionId === undefined) return undefined;
  // A sleeping supervisor still counts: its items wait for it instead of climbing past it.
  const state = chart.sessionState(sessionId);
  if (state === undefined) return undefined;
  return { workspaceId, sessionId, state, ...(position ? { positionId: position.id, tenure: position.tenure } : {}) };
}

/** Walks from a position to the owner. Vacant seats are skipped and recorded. A repeat stops the walk. */
export function walkPositions(chart: PositionChart, positionId: string): PoPositionRoute {
  const start = chart.positions.find((position) => position.id === positionId);
  const steps: PoPositionStep[] = [];
  const skipped: PoPositionSkip[] = [];
  if (!start) return { steps, skipped, endedBy: 'unavailable' };
  let seat: Seat = { kind: 'position', position: start };
  const seen = new Set([seatKey(seat)]);
  for (;;) {
    const next = above(chart, seat);
    if (typeof next === 'string') return { steps, skipped, endedBy: next };
    if (seen.has(seatKey(next))) return { steps, skipped, endedBy: 'cycle' };
    seen.add(seatKey(next));
    const step = occupant(chart, next);
    if (step && step.sessionId !== start.holderSessionId) steps.push(step);
    else {
      const place =
        next.kind === 'position'
          ? { workspaceId: next.position.workspaceId, positionId: next.position.id }
          : { workspaceId: next.workspace.id };
      skipped.push({ ...place, reason: step ? 'self' : 'vacant' });
    }
    seat = next;
  }
}

/** Checks a whole proposed chart before it is saved, because one new line can close a loop somewhere else. */
export function positionChartFault(chart: PositionChart): PositionChartFault | undefined {
  const leads = new Set<string>();
  const holders = new Set<string>();
  const ids = new Set(chart.positions.map(({ id }) => id));
  for (const position of chart.positions) {
    if (position.role === 'lead') {
      if (leads.has(position.workspaceId)) return { kind: 'two-leads', workspaceId: position.workspaceId };
      leads.add(position.workspaceId);
    }
    if (position.holderSessionId !== undefined) {
      if (holders.has(position.holderSessionId)) return { kind: 'holder-taken', sessionId: position.holderSessionId };
      holders.add(position.holderSessionId);
    }
    if (position.reportsTo !== undefined && !ids.has(position.reportsTo))
      return { kind: 'unknown-supervisor', positionId: position.id };
  }
  // Ignore suspension and outages here, so resuming a line or a workspace can never reveal a saved loop.
  const active: PositionChart = {
    ...chart,
    positions: chart.positions.map((position) => ({ ...position, lineSuspended: false })),
    workspaces: chart.workspaces.map((workspace) => ({
      ...workspace,
      available: true,
      ...(workspace.reportsTo ? { reportsTo: { ...workspace.reportsTo, suspended: false } } : {}),
    })),
  };
  for (const { id } of chart.positions)
    if (walkPositions(active, id).endedBy === 'cycle') return { kind: 'cycle', positionId: id };
  return undefined;
}
