import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import { orgChartGraph } from '@agimon-ai/po-web-dashboard/core';
import { createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

// This package has no react-dom types, so the module is loaded by a plain string.
const domServer = 'react-dom/server';

vi.mock('react-native', () => ({
  Pressable: (props: { accessibilityLabel: string; children: ReactNode }) =>
    createElement('button', { 'aria-label': props.accessibilityLabel }, props.children),
  Text: ({ children }: { children: ReactNode }) => createElement('p', null, children),
  View: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  AgentAvatar: () => null,
  Badge: 'span',
  CountBadge: () => null,
  fontOf: (value: string) => value,
}));

import { OrgChartTree } from '../src/screens/OrgChartTree';
import { orgInspectorTarget, orgTreeRows } from '../src/screens/orgTreeModel';

it('draws a position by its assistant, a sleeping one, and one that nobody fills', async () => {
  const { renderToStaticMarkup } = (await import(domServer)) as { renderToStaticMarkup(node: ReactNode): string };
  const seat = (id: string, title: string, dormant = false) => ({
    id,
    name: id,
    available: true,
    seat: { status: dormant ? 'dormant' : 'live', sessionId: id + '-seat', name: 'Session title' },
    reporting: { status: 'implicit-home' },
    positions: [
      { id: id + '-lead', title, filled: true, holderSessionId: id + '-seat', team: 2 },
      { id: id + '-open', title: 'Closer', filled: false, team: 0 },
    ],
  });
  const coordination = {
    revision: 1,
    homeSeat: { status: 'unassigned' },
    workspaces: [seat('Sales', 'Director of Sales'), seat('Finance', 'Finance lead', true)],
    reviews: [],
  } as unknown as WorkspaceCoordination;
  const [host] = orgTreeRows(
    orgChartGraph([
      {
        id: 'studio',
        name: 'Studio Mac',
        coverage: 'live',
        coordination,
        workspaces: coordination.workspaces.map(({ id, name }) => ({ id, name })),
        sessions: [
          { id: 'Sales-seat', workspaceId: 'Sales', name: 'Mira', assistant: true },
          { id: 'Finance-seat', workspaceId: 'Finance', name: 'Noor', assistant: true, dormant: true },
        ],
      },
    ]),
  );
  const markup = renderToStaticMarkup(createElement(OrgChartTree, { host: host!, onSelect: vi.fn() }));
  expect(markup).toContain('aria-label="Sales, Mira · Director of Sales · team of 2, Live"');
  expect(markup).toContain('aria-label="Finance, Noor · Finance lead · team of 2, Dormant"');
  expect(markup.split('Vacant: Closer')).toHaveLength(3);
  expect(markup).not.toContain('Session title');
});

it('shows separate compact progress and attention only when reported, and labels partial coverage', async () => {
  const { renderToStaticMarkup } = (await import(domServer)) as { renderToStaticMarkup(node: ReactNode): string };
  const progress = {
    coverage: 'complete',
    today: { completedTasks: 3, verifiedRoutineCredits: 2 },
    outstanding: {
      awaitingReturn: 1,
      actionRefs: [
        { kind: 'measurement_unavailable' },
        { kind: 'approval', canResolve: false },
        { kind: 'user_feedback', canResolve: false },
        { kind: 'blocker', canResolve: false },
        { kind: 'blocker', canResolve: true },
      ],
    },
  };
  const coordination = {
    revision: 1,
    homeSeat: { status: 'unassigned' },
    workspaces: [
      {
        id: 'release',
        available: true,
        seat: { status: 'live', sessionId: 's', name: 'Tuck' },
        reporting: { status: 'implicit-home' },
        positions: [{ id: 'lead', title: 'Release', filled: true, holderSessionId: 's', team: 0, progress }],
      },
    ],
    reviews: [],
  } as unknown as WorkspaceCoordination;
  const graph = orgChartGraph([
    {
      id: 'studio',
      name: 'Studio',
      coverage: 'live',
      coordination,
      workspaces: [{ id: 'release', name: 'Release' }],
      sessions: [{ id: 's', name: 'Tuck', workspaceId: 'release', assistant: true }],
    },
  ]);
  const render = (source?: WorkspaceCoordination) => {
    const hosts = orgTreeRows(graph, undefined, { hostId: 'studio', coordination: source });
    expect(orgInspectorTarget(hosts, 'ws:studio:release')?.progress).toBe(source ? progress : undefined);
    return renderToStaticMarkup(createElement(OrgChartTree, { host: hosts[0]!, onSelect: vi.fn() }));
  };
  expect(render()).not.toContain('completed today');
  expect(render(coordination)).toContain('3 completed today · 1 waiting');
  expect(render(coordination)).toContain('3 need you');
  progress.coverage = 'partial';
  expect(render(coordination)).toContain('Partial progress data');
  expect(render(coordination)).not.toContain('completed today');
});
