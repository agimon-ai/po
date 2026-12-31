import {
  operationalProjection,
  operationalQuery,
  type OperationalRead,
  operationalGraphKey,
  type PoOperationalGraphRecord,
  type IntelligenceAuthorityContext,
} from '@agimon-ai/po-core/intelligence';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { migrationRunner } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { expect, it, onTestFinished, vi } from 'vitest';

import contributions, { models } from '../../generated/migrations';
import { diagnose, listFindings } from '../../src/services/operationalDiagnostics';
import { openGraph, sessionGraph } from '../../src/services/operationalGraph';
import { publish } from '../../src/services/operationalGraphStore';
import { reconcile } from '../../src/services/operationalReconciliation';
import { visibility } from '../../src/services/operationalVisibility';

const ownerPackage = '@agimon-ai/po-intelligence';
const authorityPartition = JSON.stringify(['w', 's']);
const sourceId = 'po-task';
const signal = new AbortController().signal;
const task = { authorityPartition, workspaceId: 'w', sessionId: 's', kind: 'task' as const, taskId: 1 };
const record: PoOperationalGraphRecord = {
  kind: 'node',
  entity: task,
  confidence: 'confirmed',
  observedAt: 1,
  sourceId,
  sourceRevision: 1,
};

it('keeps identical task ids separate, rejects unstable snapshots and signals missing sources', async () => {
  expect(operationalGraphKey(task)).not.toBe(operationalGraphKey({ ...task, sessionId: 'other' }));
  let id = 1;
  const read = operationalProjection(sourceId, async (out) => out.node({ ...task, taskId: id++ }));
  expect((await reconcile(sourceId, authorityPartition, read, signal)).coverage.state).toBe('unavailable');
  expect(
    (
      await reconcile(
        sourceId,
        authorityPartition,
        async () => ({ coverage: { sourceId, state: 'missingSource', sourceRevision: null }, records: [] }),
        signal,
      )
    ).coverage.state,
  ).toBe('missingSource');
});

it('replays concurrent out-of-order deltas without resurrecting tombstones', async () => {
  const page = await reconcile(
    sourceId,
    authorityPartition,
    async ({ afterRevision }) => ({
      coverage: { sourceId, state: 'ready', sourceRevision: afterRevision === undefined ? 1 : 3 },
      records:
        afterRevision === undefined
          ? [record]
          : afterRevision === 1
            ? [
                { ...record, sourceRevision: 3, tombstonedAt: 3 },
                { ...record, sourceRevision: 2 },
              ]
            : [],
    }),
    signal,
  );
  expect(page.records).toEqual([{ ...record, sourceRevision: 3, tombstonedAt: 3 }]);
});

it.each(['sqlite', 'postgres'] as const)(
  'publishes equivalent generations, preserves partial records and rolls back on revocation (%s)',
  async (dialect) => {
    const db = await createTestPoDb(dialect === 'sqlite' ? ':memory:' : await openPgliteConnection());
    onTestFinished(() => db.close());
    const reports = await migrationRunner(db, [
      { ownerPackage, required: true, contributions, models: models[db.dialect as 'sqlite'] },
    ]).apply();
    expect(reports).toContainEqual(expect.objectContaining({ prefix: contributions[0].prefix, committed: true }));
    const connection = scopedNamespace(db.namespace(contributions[0].prefix, { ownerPackage }));
    let active = true;
    const access = visibility(
      () =>
        active
          ? ({
              partitionKey: 'owner',
              trustedAssistant: true,
              workspaceId: 'w',
              sessionId: 's',
              authorityFingerprint: 'a',
            } as IntelligenceAuthorityContext)
          : undefined,
      () => undefined,
    )!;
    const ready = { coverage: { sourceId, state: 'ready' as const, sourceRevision: 1 }, records: [record] };
    const rebuild = () => publish(connection, authorityPartition, [ready], access.current);
    expect(await rebuild()).toEqual([record]);
    expect(await rebuild()).toEqual([record]);
    expect(
      await publish(
        connection,
        authorityPartition,
        [{ coverage: { ...ready.coverage, state: 'partial' }, records: [] }],
        access.current,
      ),
    ).toEqual([]);
    const list = () => listFindings(connection, authorityPartition);
    expect(await list()).toMatchObject([{ category: 'partial' }]);
    const failed = {
      ...record,
      kind: 'edge' as const,
      from: task,
      to: task,
      approved: false,
      relation: 'failed',
      detail: 'private',
    };
    const fault = () =>
      publish(connection, authorityPartition, [{ ...ready, records: [record, failed] }], access.current);
    await fault();
    const [first] = await list();
    expect(first?.category).toBe('failed');
    expect(JSON.stringify(first)).not.toContain('private');
    expect(await listFindings(connection, 'other')).toEqual([]);
    await rebuild();
    expect(await list()).toEqual([]);
    await fault();
    const [again] = await list();
    expect(again?.id).toEqual(first?.id);
    expect(again?.firstObservedAt).toEqual(first?.firstObservedAt);
    expect(again!.lastObservedAt).toBeGreaterThanOrEqual(first!.lastObservedAt);
    expect(await list()).toEqual([again]);
    active = false;
    await expect(rebuild()).rejects.toThrow();
    expect(await list()).toEqual([again]);
    expect(
      await db
        .namespace(connection.prefix, { ownerPackage })
        .connection.all('SELECT ordinal FROM ' + connection.prefix + '_graph_nodes'),
    ).toHaveLength(1);
    expect(
      await publish(
        connection,
        authorityPartition,
        [{ ...ready, records: [{ ...record, tombstonedAt: 2 }] }],
        () => true,
      ),
    ).toEqual([]);
  },
  30000,
);

it('drops unexpected provider fields before staging', async () => {
  const raw = { ...record, secret: 'private', entity: { ...task, evidence: 'private' } };
  const page = await reconcile(
    sourceId,
    authorityPartition,
    async () => ({ coverage: { sourceId, state: 'ready', sourceRevision: 1 }, records: [raw] }),
    signal,
  );
  expect(page.records).toEqual([record]);
});

it('pages 100 dormant sessions through owner reads only and rejects shifted or revoked continuations', async () => {
  const db = await createTestPoDb(':memory:');
  onTestFinished(() => db.close());
  await migrationRunner(db, [
    { ownerPackage, required: true, contributions, models: models[db.dialect as 'sqlite'] },
  ]).apply();
  const services = new Map<unknown, unknown>();
  const sessions = Array.from({ length: 100 }, (_, i) => 'session-' + i);
  const read = operationalProjection(sourceId, async (out) => {
    for (const sessionId of sessions) out.node({ ...task, sessionId });
  });
  const requests = new Set<string>();
  const scope = {
    follow(key: unknown, bind: (value: Promise<ReturnType<typeof scopedNamespace>>) => () => void) {
      return (key as { name: string }).name === 'po/db-scoped'
        ? bind(Promise.resolve(scopedNamespace(db.namespace(contributions[0].prefix, { ownerPackage }))))
        : () => {};
    },
    own() {},
    resolve: (key: unknown) => services.get(key),
    provide(key: unknown, value: unknown) {
      services.set(key, value);
      return () => services.delete(key);
    },
    ask({ name }: { name: string }, request: OperationalRead) {
      requests.add(name);
      return name === operationalQuery(sourceId).name ? read(request) : undefined;
    },
  } as unknown as PoServerScopeService;
  const stop = await openGraph(scope, (message) => {
    throw new Error(message);
  });
  onTestFinished(stop);
  let fingerprint = 'initial';
  const graph = sessionGraph(
    scope,
    () =>
      ({
        trustedAssistant: true,
        workspaceId: 'w',
        sessionId: 's',
        authorityFingerprint: fingerprint,
      }) as IntelligenceAuthorityContext,
  );
  const page = (cursor?: string) => graph.query({ limit: 50, ...(cursor ? { cursor } : {}) }, signal);
  const first = await vi.waitFor(async () => {
    const result = await page();
    expect(result.nextCursor).toBeTruthy();
    return result;
  });
  expect(first.nextCursor).toBeTruthy();
  await page();
  const second = await page(first.nextCursor);
  const ids = [...first.records, ...second.records].map((r) => r.kind === 'node' && operationalGraphKey(r.entity));
  expect(new Set(ids)).toEqual(new Set(sessions.map((sessionId) => operationalGraphKey({ ...task, sessionId }))));
  expect(second.nextCursor).toBeUndefined();
  expect([...requests].every((name) => name.startsWith('po/operational/'))).toBe(true);
  sessions.unshift('earlier');
  expect((await page(first.nextCursor)).records).toEqual([]);
  const fresh = await page();
  fingerprint = 'revoked';
  expect((await page(fresh.nextCursor)).records).toEqual([]);
});
it('joins only complete metric coverage and recognizes owner drift, review and wake signals', () => {
  const metric = { kind: 'metric' as const, ownerType: 'session', ownerId: 's', authorityPartition, id: 'm' };
  const page = (sourceId: string, ...relations: string[]) => ({
    coverage: { sourceId, state: 'ready' as const, sourceRevision: 1 },
    records: relations.map((relation) => ({
      ...record,
      sourceId,
      kind: 'edge' as const,
      from: { ...metric, kind: 'review' as const },
      to: metric,
      relation,
      approved: false,
    })),
  });
  const expected = page('po-routine', 'expectsMetric');
  const owner = 'po-intelligence';
  expect(diagnose(authorityPartition, [expected, page(owner, 'sharedMetric')], 1)).toEqual([]);
  expect(diagnose(authorityPartition, [expected, page(owner)], 1)).toMatchObject([{ category: 'missingSharedMetric' }]);
  expect(
    diagnose(
      authorityPartition,
      [expected, { coverage: { sourceId: owner, state: 'unavailable', sourceRevision: null }, records: [] }],
      1,
    ),
  ).toMatchObject([{ category: 'unavailable' }]);
  const profile = ['missingAppliedKpi', 'staleAppliedKpi', 'removedConfiguredKpi'];
  const drift = ['missingTask', 'staleBinding', 'duplicateTask'];
  const wake = ['repeated-unchanged', 'recovery-overdue', 'recovery-unverified'];
  const review = 'measurement:measurement_unavailable';
  const pages = [
    page('po-profile', ...profile),
    page('po-routine', ...drift),
    page('po-wake', ...wake),
    page(owner, review, 'measurement:measured', 'measurement:not_applicable', 'private'),
  ];
  expect(
    diagnose(authorityPartition, pages, 1)
      .map((f) => f.category)
      .sort(),
  ).toEqual([...profile, ...drift, ...wake, review].sort());
});
it('separates tenures, checks overdue work, and suppresses verified completion claims', () => {
  const seat = { authorityPartition, ownerType: 'workspace', ownerId: 'w', kind: 'position' as const, id: 'p' };
  const tenure = { ...seat, kind: 'handoff' as const, ownerType: 'position', ownerId: 'p', id: '2' };
  const deadline = { ...seat, kind: 'wake' as const, id: 'retry:10' };
  const edge = (
    relation: string,
    from: typeof task | typeof seat,
    to: typeof task | typeof seat | typeof tenure | typeof deadline,
    sourceId = 'po-task',
  ) => ({ ...record, kind: 'edge' as const, from, to, sourceId, relation, approved: false });
  const page = (sourceId: string, ...records: PoOperationalGraphRecord[]) => ({
    coverage: { sourceId, state: 'ready' as const, sourceRevision: 1 },
    records,
  });
  const network = 'po-network';
  const holds = edge('holds', seat, seat, network);
  const complete = edge('completed', seat, task);
  const pages = [
    page(network, holds, edge('currentTenure', seat, tenure, network)),
    page('po-task', complete, edge('failed', task, tenure), edge('due', task, { ...deadline, id: 'due:10' })),
    page('po-blocker', edge('due', seat, deadline, 'po-blocker'), edge('exhausted', seat, seat, 'po-blocker')),
  ];
  const findings = diagnose(authorityPartition, pages, 10);
  expect(findings.every((f) => f.positionId === 'p' && f.tenure === 2)).toBe(true);
  expect(findings.map((f) => f.category).sort()).toEqual([
    'exhausted',
    'overdue',
    'overdueTask',
    'staleHandoff',
    'unverifiedCompletion',
  ]);
  expect(
    diagnose(authorityPartition, [page(network, holds), page('po-task', complete, edge('verified', seat, task))], 9),
  ).toMatchObject([{ category: 'tenureGap' }]);
});
