/// <reference lib="dom" />
// @vitest-environment jsdom
import { homeActivity } from '@agimon-ai/po-web-dashboard/core';
import { expect, it } from 'vitest';

it('shows only the published Team work beside tasks and workflows in Today', () => {
  const now = new Date(2026, 10, 12, 10).getTime();
  const result = homeActivity({
    now,
    place: 'on this computer',
    showEarlier: false,
    sessions: [],
    hosts: [
      {
        label: 'This computer',
        loading: false,
        contributions: [
          {
            pluginId: 'team',
            id: 'home',
            order: 0,
            mount: { scope: 'host' },
            data: { version: 1, label: 'Team', source: 'subagent_runs', destination: 'agents' },
          },
          {
            pluginId: 'tasks',
            id: 'home',
            order: 1,
            mount: { scope: 'host' },
            data: { version: 1, label: 'Tasks', source: 'task_graph', destination: 'tasks' },
          },
          {
            pluginId: 'workflows',
            id: 'home',
            order: 2,
            mount: { scope: 'host' },
            data: { version: 1, label: 'Workflows', source: 'workflow_runs', destination: 'workflows' },
          },
        ],
        snapshot: {
          version: 1,
          observedAt: new Date(now).toISOString(),
          sources: [{ source: 'subagent_runs', coverage: 'ready' }],
          total: 1,
          counts: { decision: 0, failure: 0, blocked: 0, running: 1, queued: 0, paused: 0, completed: 2 },
          items: [
            {
              id: 'w',
              sessionId: 'parent',
              title: 'Deploy',
              kind: 'running',
              source: 'workflow_runs',
              updatedAt: new Date(now - 60000).toISOString(),
            },
          ],
          recent: [
            {
              id: 'm',
              sessionId: 'parent',
              title: 'Manual review',
              kind: 'completed',
              source: 'subagent_runs',
              updatedAt: new Date(now - 120000).toISOString(),
            },
            {
              id: 't',
              sessionId: 'parent',
              title: 'Notes',
              kind: 'completed',
              source: 'task_graph',
              updatedAt: new Date(now - 180000).toISOString(),
            },
          ],
        },
      },
    ],
  });
  expect(result.activity.map((row) => [row.name, row.at])).toEqual([
    ['Deploy', '09:59'],
    ['Manual review', '09:58'],
    ['Notes', '09:57'],
  ]);
  expect(result.summary).toBe('Po finished 2 things today. Nothing needs you right now.');
});

it('maps session avatarUrl onto Home waiting and activity actors', () => {
  const avatarUrl = 'data:image/png;base64,HOMEAVATAR';
  const result = homeActivity({
    hosts: [{ label: 'This computer', loading: false, contributions: [] }],
    sessions: [
      {
        id: 'host-a::s1',
        avatarUrl,
        entry: {
          summary: {
            id: 'host-a::s1',
            name: 'Waiting session',
            status: 'idle',
            awaitingInput: true,
            updatedAt: '2026-12-07T00:00:00.000Z',
            profile: { name: 'ponytail', displayName: 'Ponytail', iconVersion: 'v1' },
          },
        } as never,
      },
      {
        id: 'host-a::s2',
        avatarUrl,
        entry: {
          summary: {
            id: 'host-a::s2',
            name: 'Recent session',
            status: 'idle',
            awaitingInput: false,
            updatedAt: '2026-12-07T00:01:00.000Z',
            profile: { name: 'ponytail', displayName: 'Ponytail', iconVersion: 'v1' },
          },
        } as never,
      },
    ],
    showEarlier: false,
    now: Date.parse('2026-12-07T00:05:00.000Z'),
  });

  expect(result.waiting.find((row) => row.name === 'Waiting session')?.actor?.image).toBe(avatarUrl);
  expect(result.activity.find((row) => row.name === 'Recent session')?.actor?.image).toBe(avatarUrl);
});
