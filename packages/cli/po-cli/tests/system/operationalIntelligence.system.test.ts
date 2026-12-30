import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';
import { expect, it, onTestFinished, vi } from 'vitest';

// As in objectiveCrash, load the real package implementations without shipping private imports.
const load = (path: string) => import(new URL('../../../../foundations/po-' + path + '.ts', import.meta.url).href);
const blocker = (name: string) => load('blocker/src/services/' + name + '/index');
const intelligence = (name: string) => load('intelligence/src/services/' + name + '/index');

type TestDb = Awaited<ReturnType<typeof createTestPoDb>>;
/** Each owner's tables arrive with its models, as a server admits them together. */
async function namespaceOf(db: TestDb, generated: ReturnType<typeof load>) {
  const { default: contributions, models } = await generated;
  return testNamespace(db, contributions[0], models);
}

const workspaceId = 'workspace';
const owner = (sessionId: string) => ({
  workspaceId,
  sessionId,
  authorityPartition: JSON.stringify([workspaceId, sessionId]),
});

async function open(file: string) {
  const db = await createTestPoDb(file);
  try {
    const database = await namespaceOf(db, load('blocker/generated/migrations'));
    const graph = await namespaceOf(db, load('intelligence/generated/migrations'));
    return { db, database, graph, close: () => db.close() };
  } catch (error) {
    await db.close();
    throw error;
  }
}

it('reopens a shared blocker, assesses once and admits one resumption per eligible session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'operational-'));
  const file = join(dir, 'host.db');
  const { createBlockerService } = await blocker('blockerService');
  const { createWakeProvider } = await blocker('wakeProvider');
  const origin = owner('a');
  const peer = owner('b');
  let time = 0;
  const now = () => time;
  let host = await open(file);
  onTestFinished(async () => {
    await host.close();
    await rm(dir, { recursive: true, force: true });
  });
  const service = () => createBlockerService({ database: host.database, now });
  const result = await service().report(origin, {
    category: 'technical',
    requestId: 'shared',
    action: 'Check build',
    links: [{ relation: 'blocks', entity: { ...origin, sessionId: peer.sessionId, kind: 'task', taskId: 5 } }],
  });
  expect(result.status).toBe('accepted');
  const blockerId = result.blocker.id;
  const restart = async () => {
    await host.close();
    host = await open(file);
  };
  await restart();
  const provider = () =>
    createWakeProvider({
      database: host.database,
      now,
      enabled: () => true,
      random: () => 0.5,
      runtime: async ({ sessionId }: { sessionId: string }) => ({
        ...owner(sessionId),
        runtimeGeneration: 1,
        trusted: true,
        participating: true,
        profileReady: true,
        revoked: false,
        removed: false,
        purged: false,
        archived: false,
        paused: false,
        fenced: false,
        authorizedResumptions: [JSON.stringify([blockerId, 3, workspaceId, peer.sessionId])],
      }),
      positions: () => ({ verifyCaller: () => ({ ok: false, reason: 'not-assigned' }) }),
      tasks: () => ({ exists: async () => true, prerequisitesMet: async () => true }),
      changed: vi.fn(),
      onChanged: () => vi.fn(),
    });
  const admitted: string[] = [];
  const dispatch = (target: typeof origin) =>
    provider().due(target, async (kind: string, _key: string, verify: () => Promise<boolean>) => {
      if (!(await verify())) return false;
      admitted.push(kind + ':' + target.sessionId);
      return true;
    });
  expect(await provider().deadlines()).toMatchObject([{ sessionId: 'a', at: 900000 }]);
  time = 900000;
  const chart = organization([origin.sessionId]);
  await project(host.graph, chart, origin, service());
  const doctor = await inspectGraph(host.graph, chart);
  const { issues } = await doctor.scan({ scope: 'self' });
  expect(issues).toMatchObject([{ sourceId: 'po-blocker', category: 'overdue' }]);
  expect(JSON.stringify(issues[0].entities)).toContain(blockerId);
  expect(await doctor.trace({ id: issues[0].id })).toEqual(issues);
  await dispatch(origin);
  await dispatch(origin);
  expect(admitted).toEqual(['assessment:a']);
  const resolution = await service().mutate(origin, {
    kind: 'resolve',
    blockerId,
    authorityPartition: origin.authorityPartition,
    expectedRevision: 2,
  });
  expect(resolution.status).toBe('accepted');
  await dispatch(origin);
  await restart();
  await dispatch(origin);
  await dispatch(peer);
  await dispatch(peer);
  expect(admitted).toEqual(['assessment:a', 'resumption:a', 'resumption:b']);
  expect(await provider().deadlines()).toEqual([]);
  await project(host.graph, chart, origin, service());
  expect(await (await inspectGraph(host.graph, chart)).trace({ id: issues[0].id })).toEqual([]);
  await measure(host.db, host.graph, peer.sessionId);
});

function organization(ids: string[]) {
  const positions = ids.map((holderSessionId) => ({
    workspaceId,
    holderSessionId,
    id: 'seat-' + holderSessionId,
    tenureOpen: true,
    tenure: 1,
    revision: 1,
  }));
  const seats = new Map(positions.map((p) => [p.holderSessionId, p]));
  return {
    list: () => positions,
    verifyCaller: ({ sessionId }: { sessionId: string }) => ({
      ok: seats.has(sessionId),
      position: seats.get(sessionId),
    }),
    route: (id: string) => ({ steps: id === positions[0].id ? [] : [{ positionId: positions[0].id, workspaceId }] }),
  };
}

async function project(
  graph: ScopedPoDbNamespace,
  chart: ReturnType<typeof organization>,
  origin: ReturnType<typeof owner>,
  service: unknown,
) {
  const { networkSource } = await load('network/src/services/operationalSource/index');
  const { blockerProjection } = await blocker('blockerProjection');
  const { publish } = await intelligence('operationalGraphStore');
  const request = { authorityPartition: origin.authorityPartition, limit: 200, signal: new AbortController().signal };
  const pages = [
    await networkSource(() => chart, origin.sessionId)(request),
    await blockerProjection({ service: () => service, origin: () => origin })(request),
  ];
  const clock = vi.spyOn(Date, 'now').mockReturnValue(900000);
  try {
    await publish(graph, origin.authorityPartition, pages, () => true);
  } finally {
    clock.mockRestore();
  }
}

async function inspectGraph(graph: ScopedPoDbNamespace, chart: ReturnType<typeof organization>) {
  const { createIntelligenceDoctorNamespace } = await intelligence('intelligenceDoctorNamespace');
  const sessionId = chart.list()[0].holderSessionId;
  return createIntelligenceDoctorNamespace({
    sessionId,
    chart: () => chart,
    connection: () => graph,
    registry: { generationOf: () => 1, isActive: () => true },
    resolve: () => ({
      workspaceId,
      sessionId,
      partitionKey: 'self',
      trustedAssistant: true,
      sessionGeneration: 1,
      grants: ['intelligenceDoctor:managed:po-blocker'],
    }),
  }).bind({ sessionId, caller: 'main', signal: new AbortController().signal, onDispose: vi.fn() });
}

it('reads a managed 100-session org from stored findings with at most one query per session', async () => {
  const host = await open(':memory:');
  onTestFinished(() => host.close());
  const ids = Array.from({ length: 100 }, (_, i) => String(i));
  const chart = organization(ids);
  const { createBlockerService } = await blocker('blockerService');
  const service = createBlockerService({ database: host.database, now: () => 0 });
  for (const sessionId of ids) {
    const origin = owner(sessionId);
    const result = await service.report(origin, {
      requestId: 'health-' + sessionId,
      category: 'technical',
      action: 'Inspect build',
      links: [],
    });
    expect(result.status).toBe('accepted');
    await project(host.graph, chart, origin, service);
  }
  const doctor = await inspectGraph(host.graph, chart);
  // The scan has only the chart and stored projections, not a session loader or Wake runtime.
  const reads = vi.spyOn(host.db.connection, 'all');
  const single = vi.spyOn(host.db.connection, 'get');
  const transactions = vi.spyOn(host.db.connection, 'transaction');
  const writes = vi.spyOn(host.db.connection, 'run');
  const { issues } = await doctor.scan({ scope: 'managed', depth: 2 });
  expect(issues).toHaveLength(100);
  expect(new Set(issues.map((issue: { positionId: string }) => issue.positionId))).toEqual(
    new Set(chart.list().map((p) => p.id)),
  );
  expect(reads.mock.calls.length + single.mock.calls.length).toBeLessThanOrEqual(100);
  expect(transactions).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
});

async function measure(
  db: Awaited<ReturnType<typeof createTestPoDb>>,
  connection: ScopedPoDbNamespace,
  sessionId: string,
) {
  const agent = (path: string) =>
    import(new URL('../../../../../layers/agent/po-' + path + '.ts', import.meta.url).href);
  const { planRoutines } = await agent('routine/src/services/routinePlanner/index');
  const { taskCredits } = await agent('task/src/services/taskCredits/index');

  const { createObjectiveBook } = await intelligence('objectiveBook');
  const { createMeasurementDuty, createMeasurementSources } = await load(
    'intelligence/src/services/objectiveBook/measurementDuty',
  );

  const key = { ownerType: 'organization', ownerId: 'org', objectiveId: 'deliveries' };
  const metricRef = { sourceId: 'task_credits', metricId: 'deliveries' };
  const [{ binding }] = planRoutines('operations', [
    {
      id: 'delivery',
      objective: 'Deliver',
      checks: ['Receipt'],
      kpis: [
        {
          id: 'delivery',
          action: 'Deliver',
          window: 'daily',
          target: 1,
          timezone: 'UTC',
          objectiveRef: key,
          metricRef,
        },
      ],
    },
  ]);
  const now = () => Date.UTC(2026, 11, 21, 12);
  const credit = {
    definition: binding.definition,
    objectiveRef: key,
    metricRef,
    startedAt: new Date(now() - 1000).toISOString(),
    completedAt: new Date(now() - 1).toISOString(),
    evidenceHashes: ['a', 'b'],
  };
  const document = {
    version: 1,
    rev: 1,
    nextId: 6,
    tasks: [
      {
        id: 5,
        status: 'pending',
        subject: 'Deliver',
        binding,
        credits: [credit, { ...credit, evidenceHashes: ['b', 'a'] }],
      },
    ],
  };
  const namespace = await namespaceOf(db, agent('task/generated/migrations'));

  const registry = createMeasurementSources();
  const book = createObjectiveBook({
    connection,
    positions: () => undefined,
    now,
    sources: () => registry.sources.values(),
  });
  const onError = vi.fn();
  const provider = taskCredits(namespace, () => registration.changed(), onError);
  const registration = registry.service.register(provider.source);
  const handle = provider.attach(() => ({ workspaceId, sessionId, organizational: true, covered: true, document }));
  const duty = createMeasurementDuty({ book, sources: registry.sources, now, onError });
  const refresh = async () => {
    duty.request();
    await duty.idle();
  };
  const readings = () => db.connection.all(`SELECT amount FROM ${connection.prefix}_readings`);
  try {
    await book.apply(
      [
        {
          kind: 'create',
          key,
          draft: {
            measure: 'Deliveries',
            unit: 'executions',
            kind: 'count',
            startValue: 0,
            target: 1,
            doneCondition: 'Delivered',
            requiredEvidence: 'Receipt',
            numberSource: 'own',
            window: { period: 'weekly', timeZone: 'UTC' },
          },
        },
      ],
      { approvedBy: 'owner', reason: 'Approved delivery target' },
    );
    await refresh();
    expect(await readings()).toEqual([]);
    await book.setRules({ scopeType: 'organization', scopeId: 'org' }, 0, {
      metrics: [{ objectiveId: key.objectiveId, ...metricRef }],
    });
    await refresh();
    await refresh();
    expect(onError).not.toHaveBeenCalled();
    expect(await book.status(key)).toMatchObject({ state: 'known', value: 1 });
    expect(await readings()).toEqual([{ amount: 1 }]);
  } finally {
    duty.dispose();
    handle.dispose();
    registration.dispose();
  }
}
