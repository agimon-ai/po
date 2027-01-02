import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ProgressDetail, ProgressLine } from '../../src/web/features/orgChart/AssistantProgressView';
import { orgChartGraph } from '../../src/web/lib/orgChartGraph';
import type { OrgChartHost } from '../../src/web/lib/orgChartModel';
import { sessionCompletions } from '../../src/web/lib/sessionMentions';

type Row = WorkspaceCoordination['workspaces'][number];
const row = (positions?: Row['positions']): Row => ({
  id: 'sales',
  name: 'Sales',
  available: true,
  seat: { status: 'live', sessionId: 'mira', name: 'Pipeline review' },
  reporting: { status: 'implicit-home' },
  ...(positions === undefined ? {} : { positions }),
});
const host = (positions?: Row['positions']): OrgChartHost => ({
  id: 'local',
  name: 'This host',
  coverage: 'live',
  coordination: {
    revision: 1,
    homeSeat: { status: 'unassigned' },
    reviews: [],
    workspaces: [
      {
        id: 'home',
        kind: 'session',
        available: true,
        seat: { status: 'unassigned' },
        reporting: { status: 'implicit-home' },
      },
      row(positions),
    ],
  },
  workspaces: [{ id: 'home' }, { id: 'sales', name: 'Sales' }],
  sessions: [
    { id: 'mira', workspaceId: 'sales', name: 'Mira', assistant: true },
    { id: 'ada', workspaceId: 'sales', name: 'Ada', assistant: true },
  ],
});
const sales = (positions?: Row['positions']) =>
  orgChartGraph([host(positions)]).nodes.find((node) => node.data.kind === 'workspace')!.data;

describe('org chart positions', () => {
  it('names the seat by its assistant and shows position, team size and vacancies', () => {
    expect(
      sales([
        { id: 'p1', title: 'Director of Sales', filled: true, holderSessionId: 'mira', team: 2 },
        { id: 'p2', title: 'Analyst', filled: true, holderSessionId: 'ada', team: 0 },
        { id: 'p3', title: 'Closer', filled: false, team: 0 },
      ]),
    ).toMatchObject({
      seat: { name: 'Mira' },
      seatRole: 'Director of Sales',
      teamSize: 2,
      vacancies: ['Closer'],
      members: [{ sessionId: 'ada', name: 'Ada', role: 'Analyst' }],
    });
  });

  it('does not call a position vacant when its holder is hidden from this viewer', () => {
    const data = sales([{ id: 'p1', title: 'Director of Sales', filled: true, team: 0 }]);
    expect(data).not.toHaveProperty('vacancies');
    expect(data).not.toHaveProperty('seatRole');
  });

  it('puts the objective, number and health on the seat and on a member', () => {
    const falling = {
      health: 'falling',
      objective: { measure: 'Calls', unit: 'calls', target: 10, value: 4 },
    } as const;
    const unknown = { health: 'unknown', objective: { measure: 'Reports', unit: 'reports', target: 5 } } as const;
    const data = sales([
      { id: 'p1', title: 'Director of Sales', filled: true, holderSessionId: 'mira', team: 1, result: falling },
      { id: 'p2', title: 'Analyst', filled: true, holderSessionId: 'ada', team: 0, result: unknown },
    ]);
    expect(data).toMatchObject({ result: falling, members: [{ sessionId: 'ada', result: unknown }] });
    expect(data.kind === 'workspace' && data.members[0]?.result?.objective).not.toHaveProperty('value');
  });

  it('reads an older host without positions', () => {
    const data = sales();
    expect(data).toMatchObject({ seat: { name: 'Mira' }, members: [{ name: 'Ada' }] });
    expect(data).not.toHaveProperty('vacancies');
  });
});

it('finds an assistant by name or position while the reference keeps the session title', () => {
  const sessions = [
    {
      id: 'mira',
      name: 'Pipeline review',
      detail: 'idle',
      assistant: { name: 'Mira', role: 'Director of Sales' },
    },
    { id: 'notes', name: 'Release notes', detail: 'idle' },
  ];
  for (const query of ['mira', 'director', 'pipeline'])
    expect(sessionCompletions(sessions, query)).toEqual([
      { insert: '@session:pipeline-review ', label: 'Mira', detail: 'Director of Sales · idle' },
    ]);
  expect(sessionCompletions(sessions, 'notes')[0]?.detail).toBe('Session · idle');
});

it('keeps partial progress with its holder and omits progress for older hosts', () => {
  const progress = {
    coverage: 'partial' as const,
    asOf: 1,
    timeZone: 'UTC',
    today: { completedTasks: 3, verifiedRoutineCredits: 2 },
    thisWeek: { completedTasks: 17, verifiedRoutineCredits: 8 },
    outstanding: {
      inProgress: 2,
      awaitingReturn: 1,
      overdue: 0,
      actionableBlockers: 0,
      delegationSummaries: [],
      actionRefs: [{ kind: 'measurement_unavailable' as const, positionId: 'p', count: 1 }],
    },
  };
  const data = sales([{ id: 'p', title: 'Release', filled: true, holderSessionId: 'ada', team: 0, progress }]);
  expect(data).not.toHaveProperty('progress');
  expect(data).toMatchObject({ members: [{ sessionId: 'ada', progress }] });
  expect(renderToStaticMarkup(createElement(ProgressLine, { progress: undefined }))).toBe('');
  const html = renderToStaticMarkup(createElement(ProgressDetail, { progress, result: undefined, open: undefined }));
  expect(html).toContain('Partial progress');
  expect(html).toContain('Needs a number');
  expect(html).not.toContain('Review request');
});
