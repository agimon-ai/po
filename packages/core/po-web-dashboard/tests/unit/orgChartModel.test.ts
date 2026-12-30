import { describe, expect, it } from 'vitest';

import { projectOrgChart, sessionOrgSummary, type OrgChartHost } from '../../src/web/lib/orgChartModel';

const host: OrgChartHost = {
  id: 'studio',
  name: 'Studio Mac',
  coverage: 'live',
  workspaces: [
    { id: 'build', name: 'Build' },
    { id: 'platform', name: 'Platform' },
    { id: 'private', name: 'Hidden' },
  ],
  sessions: [
    { id: 'runner', workspaceId: 'build', name: 'Runner', assistant: true },
    { id: 'private-runner', workspaceId: 'private', name: 'Private runner', assistant: true },
  ],
  coordination: {
    revision: 1,
    homeSeat: { status: 'unassigned' },
    reviews: [],
    workspaces: [
      {
        id: 'build',
        available: true,
        seat: { status: 'dormant', sessionId: 'rowan', name: 'Rowan' },
        reporting: { status: 'suspended', coordinatorWorkspaceId: 'platform' },
      },
      { id: 'platform', available: true, seat: { status: 'not-visible' }, reporting: { status: 'sandboxed' } },
    ],
  },
};

describe('organization chart projection', () => {
  it('keeps containment separate from authorized reporting and never projects hidden inventory', () => {
    const result = projectOrgChart([host], { host: 'studio', workspace: 'build', session: 'runner' });
    expect(result.hosts[0]?.workspaces).toMatchObject([
      {
        key: 'studio:build',
        reporting: 'Reporting to Platform is paused. Home has not taken over.',
        seat: { status: 'dormant' },
        selected: true,
        sessions: [{ id: 'runner', selected: true }],
      },
      {
        key: 'studio:platform',
        reporting: 'Sandboxed. Repository reporting does not apply.',
        seat: { status: 'not-visible' },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('Private runner');
  });

  it('isolates failed hosts, permits Cloud navigation, and does not use stale data after denial', () => {
    const result = projectOrgChart([
      host,
      { ...host, id: 'cloud', coverage: 'unsupported' },
      { ...host, id: 'laptop', coverage: 'offline' },
      { ...host, id: 'denied', coverage: 'denied' },
    ]);
    expect(result.partialCoverage).toBe(true);
    expect(result.hosts.map((group) => group.workspaces[0]?.key)).toEqual([
      'studio:build',
      'cloud:build',
      undefined,
      undefined,
    ]);
    expect(result.hosts[3]).toMatchObject({ reviews: [], homeSeat: undefined });
    expect(
      projectOrgChart([host], { host: 'studio', workspace: 'build', session: 'closed' }).hosts[0]?.workspaces[0]
        ?.sessionMissing,
    ).toBe(true);
  });

  it('defaults to assistants and coordinator seats, excluding ordinary chats unless includeOrdinarySessions is set', () => {
    const matrixHost: OrgChartHost = {
      ...host,
      sessions: [
        { id: 'ordinary-chat', workspaceId: 'build', name: 'Quick chat', assistant: false },
        { id: 'rowan', workspaceId: 'build', name: 'Rowan', dormant: true, assistant: false },
        { id: 'plain-assistant', workspaceId: 'build', name: 'Plain assistant', assistant: true },
        { id: 'coord-assistant', workspaceId: 'platform', name: 'Coord assistant', assistant: true },
      ],
    };
    const defaultResult = projectOrgChart([matrixHost]);
    expect(defaultResult.hosts[0]?.workspaces[0]?.sessions.map((s) => [s.id, s.assistant])).toEqual([
      ['rowan', false],
      ['plain-assistant', true],
    ]);
    expect(defaultResult.hosts[0]?.workspaces[1]?.sessions.map((s) => s.id)).toEqual(['coord-assistant']);

    const withOrdinary = projectOrgChart([matrixHost], {}, { includeOrdinarySessions: true });
    expect(withOrdinary.hosts[0]?.workspaces[0]?.sessions.map((s) => s.id)).toEqual([
      'ordinary-chat',
      'rowan',
      'plain-assistant',
    ]);
  });
});

describe('sessionOrgSummary', () => {
  const org: OrgChartHost = {
    id: 'mac',
    name: 'Mac',
    coverage: 'live',
    workspaces: [
      { id: 'platform', name: 'Platform' },
      { id: 'build', name: 'Build' },
      { id: 'apps', name: 'Apps' },
    ],
    sessions: [
      { id: 'helper', workspaceId: 'build', name: 'Helper', assistant: true },
      { id: 'plain', workspaceId: 'build', name: 'Plain' },
    ],
    coordination: {
      revision: 1,
      homeSeat: { status: 'live', sessionId: 'hana', name: 'Hana' },
      reviews: [],
      workspaces: [
        {
          id: 'platform',
          available: true,
          seat: { status: 'live', sessionId: 'pia', name: 'Pia' },
          reporting: { status: 'implicit-home' },
          decisionBoundary: '\nShip only reviewed changes.\nSecond line',
        },
        {
          id: 'build',
          available: true,
          seat: { status: 'dormant', sessionId: 'rowan', name: 'Rowan' },
          reporting: {
            status: 'suspended',
            coordinatorWorkspaceId: 'platform',
          },
          decisionBoundary: 'x'.repeat(120),
        },
        {
          id: 'apps',
          available: true,
          seat: { status: 'unassigned' },
          reporting: { status: 'approved', coordinatorWorkspaceId: 'platform' },
        },
      ],
    },
  };

  it('describes the Home coordinator', () => {
    expect(sessionOrgSummary([org], 'home', 'hana')).toEqual({
      role: 'home-coordinator',
      hostId: 'mac',
      workspaceId: 'home',
      downstream: { count: 1, labels: ['Platform'] },
    });
  });

  it('describes a workspace coordinator with downstream workspaces and a one-line boundary', () => {
    expect(sessionOrgSummary([org], 'platform', 'pia')).toEqual({
      role: 'workspace-coordinator',
      hostId: 'mac',
      workspaceId: 'platform',
      upstream: { label: 'Home', home: true },
      downstream: { count: 2, labels: ['Apps', 'Build'] },
      decisionBoundaryPreview: 'Ship only reviewed changes.',
    });
    const build = sessionOrgSummary([org], 'build', 'rowan');
    expect(build?.upstream).toEqual({
      label: 'Platform',
      workspaceId: 'platform',
      paused: true,
    });
    expect(build?.decisionBoundaryPreview).toHaveLength(80);
  });

  it('describes a member assistant and ignores ordinary sessions', () => {
    expect(sessionOrgSummary([org], 'build', 'helper')).toMatchObject({
      role: 'member-assistant',
      upstream: { label: 'Rowan', workspaceId: 'build' },
      downstream: { count: 0, labels: [] },
    });
    expect(sessionOrgSummary([org], 'build', 'plain')).toBeUndefined();
    expect(sessionOrgSummary([{ ...org, coordination: undefined }], 'build', 'helper')).toBeUndefined();
  });

  it('keeps reporting status and upstream workspace on projected workspaces', () => {
    expect(projectOrgChart([org]).hosts[0]?.workspaces.find((entry) => entry.id === 'build')).toMatchObject({
      reportingStatus: 'suspended',
      upstreamWorkspaceId: 'platform',
    });
  });
});
it('keeps Home members under the assigned coordinator and limits summaries to authorized rows', () => {
  const homeSeat = { status: 'live', sessionId: 'hana', name: 'Hana' } as const;
  const mac: OrgChartHost = {
    ...host,
    workspaces: [{ id: 'personal' }],
    sessions: [
      { id: 'hana', name: 'Hana', workspaceId: 'personal' },
      { id: 'second', name: 'Hana', workspaceId: 'personal', assistant: true },
    ],
    coordination: {
      revision: 1,
      reviews: [],
      homeSeat,
      workspaces: [
        { id: 'personal', kind: 'session', available: true, seat: homeSeat, reporting: { status: 'implicit-home' } },
      ],
    },
  };
  expect(projectOrgChart([mac], { host: 'studio', session: 'second' }).hosts[0]?.workspaces[0]?.sessions).toMatchObject(
    [
      { id: 'hana', selected: false },
      { id: 'second', selected: true },
    ],
  );
  expect(sessionOrgSummary([mac], 'personal', 'hana')).toMatchObject({
    role: 'home-coordinator',
    downstream: { labels: [] },
  });
  expect(sessionOrgSummary([mac], 'personal', 'second')).toMatchObject({
    role: 'member-assistant',
    upstream: { label: 'Hana', workspaceId: 'personal' },
  });
  expect(sessionOrgSummary([{ ...mac, coverage: 'denied' }], 'personal', 'hana')).toBeUndefined();
  expect(sessionOrgSummary([host], 'private', 'private-runner')).toBeUndefined();
});
