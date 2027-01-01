import { expect, it, onTestFinished } from 'vitest';

import { createOrgChartPeerProjection } from '../../src/builders/server/orgChartPeerProjection';

// As in operationalIntelligence.system.test, exercise real services without shipping private imports.
const load = (path: string) => import(new URL('../../../../foundations/po-' + path + '.ts', import.meta.url).href);

async function fixture() {
  const { createPositionService } = await load('network/src/services/positionService/index');
  const { positionDatabase } = await load('network/tests/positionDatabase');
  const access = { trusted: true, available: true, allowOther: false, child: false };
  const workspaces = [
    { id: 'home', home: true, available: true },
    { id: 'other', home: false, available: true },
  ];
  const positions = await createPositionService({
    connection: await positionDatabase(),
    workspaces: () => workspaces,
    session: (id: string) => ({
      state: 'live',
      trusted: access.trusted,
      workspaceId: id === 'remote' ? 'other' : 'home',
    }),
    onError: (error: unknown) => {
      throw error;
    },
  });
  onTestFinished(() => positions.close());
  await positions.apply(0, [
    { kind: 'save', position: { id: 'director', workspaceId: 'home', title: 'PRIVATE', role: 'lead' } },
    { kind: 'save', position: { id: 'local', workspaceId: 'home', title: 'Local', role: 'member' } },
    { kind: 'save', position: { id: 'remote', workspaceId: 'other', title: 'Remote', role: 'lead' } },
    { kind: 'assign', positionId: 'director', sessionId: 'caller' },
    { kind: 'assign', positionId: 'local', sessionId: 'staff' },
    { kind: 'assign', positionId: 'remote', sessionId: 'remote' },
  ]);
  const projector = createOrgChartPeerProjection({
    records: () => workspaces.map(({ id }) => ({ id, root: '/' + id })),
    reporting: () => new Map(),
    hubWorkspaces: () => workspaces,
    liveSessions: () => [
      { id: 'caller', workspaceId: 'home', ...(access.child ? { parentSessionId: 'parent' } : {}) },
      { id: 'ordinary', workspaceId: 'home' },
    ],
    dormantSessions: () => [],
    allowsWorkspace: (id) => id === 'home' || access.allowOther,
    positions: () => (access.available ? positions : undefined),
  });
  return { positions, access, project: (id = 'caller') => projector.projectForPeerGraph(id) };
}

it('reads the current trusted main holder and counts only visible direct reports', async () => {
  const { access, project } = await fixture();
  expect(project()).toMatchObject({
    selfPositionAssigned: true,
    selfPositionId: 'director',
    selfPositionRole: 'lead',
    selfDirectReportCount: 1,
  });
  expect(JSON.stringify(project())).not.toContain('PRIVATE');
  access.allowOther = true;
  expect(project().selfDirectReportCount).toBe(2);
  expect(project('ordinary').selfPositionAssigned).toBe(false);
  access.child = true;
  expect(project()).not.toHaveProperty('selfPositionId');
  access.child = false;
  access.trusted = false;
  expect(project()).not.toHaveProperty('selfDirectReportCount');
  access.trusted = true;
  access.available = false;
  expect(project()).not.toHaveProperty('selfPositionAssigned');
});

it('counts only current position objectives and distinguishes an empty book from denied coverage', async () => {
  const { access, positions, project } = await fixture();
  const { objectiveBookDatabase } = await load('intelligence/tests/objectiveBookDatabase');
  const { createObjectiveBook } = await load('intelligence/src/services/objectiveBook/index');
  const { objectiveSource } = await load('intelligence/src/services/operationalSources/index');
  const { readOrgActivity } = await load('network/src/services/sessionSurface/orgChartPrompt');
  const connection = await objectiveBookDatabase();
  onTestFinished(connection.close);
  const book = createObjectiveBook({ connection, positions: () => positions, now: () => Date.UTC(2026, 11, 21) });
  const source = objectiveSource({ resolve: () => positions }, book, connection);
  const positionId = project().selfPositionId!;
  const activity = () =>
    readOrgActivity(
      {
        query: async ({ limit }: { limit: number }) => {
          const page = await source({ authorityPartition: JSON.stringify(['home', 'caller']), limit });
          return { ...page, coverage: [page.coverage] };
        },
      },
      'caller',
      positionId,
      new AbortController().signal,
    );
  const owner = { reason: 'Test', approvedBy: 'owner' };
  const draft = {
    measure: 'Private',
    unit: 'calls',
    kind: 'count',
    startValue: 0,
    target: 10,
    doneCondition: 'done',
    requiredEvidence: 'receipt',
    numberSource: 'own',
    window: { period: 'weekly', timeZone: 'UTC' },
  } as const;
  const key = { ownerType: 'position', ownerId: positionId, objectiveId: 'goal' } as const;
  await book.apply(
    [
      { kind: 'create', key, draft },
      { kind: 'create', key: { ...key, ownerId: 'local' }, draft },
    ],
    owner,
  );
  expect(await activity()).toEqual({ selfActiveObjectiveCount: 1 });
  await book.apply([{ kind: 'retire', key, expectedRevision: 1 }], owner);
  expect(await activity()).toEqual({ selfActiveObjectiveCount: 0 });
  access.trusted = false;
  expect(await activity()).toEqual({});
});
