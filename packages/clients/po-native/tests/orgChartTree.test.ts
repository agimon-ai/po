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
import { orgTreeRows } from '../src/screens/orgTreeModel';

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
