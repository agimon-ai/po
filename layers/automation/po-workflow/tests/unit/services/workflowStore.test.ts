import { createPoDb, type PoDbHandle } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import migrations from '../../../generated/migrations';
import { PoDbWorkflowStoreService } from '../../../src/services/workflowStore';
import type { AdmitRunInput, WorkflowFence } from '../../../src/services/workflowStore/type';
import { openWorkflowStore, workflowNamespace } from '../../helpers/workflowDatabase';
const { prefix } = migrations[0];
const SCOPE = { authorityId: 'session-a', workspaceId: 'default' };
const handles: PoDbHandle[] = [];

async function openStore() {
  const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
  handles.push(db);
  let clock = 1_000;
  return { db, store: await openWorkflowStore({ db, now: () => clock++ }) };
}

function launch(overrides: Partial<AdmitRunInput> = {}): AdmitRunInput {
  return {
    ...SCOPE,
    runKey: 'blog',
    launcherSessionId: 'launcher',
    attemptId: crypto.randomUUID(),
    requestHash: 'hash-1',
    ownerSessionId: 'owner',
    configuration: { name: 'blog' },
    ...overrides,
  };
}

async function admitted(store: PoDbWorkflowStoreService, input = launch()) {
  const result = await store.admitRun(input);
  if (result.status !== 'admitted') throw new Error(`Expected admission, got ${result.status}`);
  return result;
}

async function finish(store: PoDbWorkflowStoreService, fence: WorkflowFence, runId: string) {
  const run = (await store.readRun(runId))!;
  return store.updateRun({ runId, expectedRevision: run.revision, fence, lifecycle: 'completed' });
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
});

describe('PoDbWorkflowStoreService migrations', () => {
  it('creates only package-prefixed objects and is idempotent across reopen', async () => {
    const { db } = await openStore();
    await openWorkflowStore({ db });
    const objects = await db.connection.all<{ name: string }>(
      // po-db's own namespace registry is shared infrastructure, not a workflow object.
      "SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'po!_db!_%' ESCAPE '!' ORDER BY name",
    );
    expect(objects.length).toBeGreaterThan(0);
    expect(objects.map(({ name }) => name).filter((name) => !name.startsWith(`${prefix}_`))).toEqual([]);
    expect(await db.connection.get(`SELECT MAX(version) AS version FROM ${prefix}_migrations`)).toEqual({ version: 1 });
    expect(objects.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        `${prefix}_artifacts_head`,
        `${prefix}_versions_object`,
        `${prefix}_versions_unswept`,
        `${prefix}_runs_generation`,
        `${prefix}_dynamic_created`,
        `${prefix}_dynamic_owner_created`,
      ]),
    );
  });
});

it('reopens a populated v1 SQLite ledger without losing owner history', async () => {
  const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
  handles.push(db);
  const original = PoDbWorkflowStoreService.attach({ namespace: await workflowNamespace(db) });
  const { run } = await admitted(original);
  const upgraded = await openWorkflowStore({ db });
  expect(await upgraded.readRun(run.runId)).toEqual(run);
  expect(await upgraded.listDynamicRuns(SCOPE.authorityId, 'owner')).toEqual([]);
});

it.each(['sqlite', 'postgres'])(
  'orders path-filtered artifacts beyond safe integers and pages tied events on %s',
  async (dialect) => {
    const db = createPoDb(
      dialect === 'postgres'
        ? { connection: await openPgliteConnection() }
        : { database: await openNodeSqliteDatabase(':memory:') },
    );
    handles.push(db);
    const store = await openWorkflowStore({ db, now: () => 1000 });
    const {
      run: { runId },
    } = await admitted(store);
    if (dialect === 'postgres')
      await db.connection.run(
        `ALTER TABLE ${prefix}_artifact_versions ALTER COLUMN rowid RESTART WITH 9007199254740992`,
      );
    const commit = (path: string, expectedSeq: number) =>
      store.commitArtifactVersion({
        runId,
        path,
        expectedSeq,
        sha: String(expectedSeq),
        size: 3,
        writer: { job: 'lead', step: 'draft' },
      });
    const first = await commit('report', 0);
    if (dialect === 'sqlite') await db.connection.run(`UPDATE ${prefix}_artifact_versions SET rowid=9007199254740992`);
    const second = await commit('report', 1);
    const other = await commit('other', 0);
    const third = await commit('report', 2);
    expect(await store.listArtifactVersions(runId, 'report')).toEqual([first, second, third]);
    expect(await store.listArtifactVersions(runId)).toEqual([first, second, other, third]);
    await store.appendEvent(runId, { kind: 'progress' });
    await store.appendEvent(runId, { kind: 'terminal' });
    const page = await store.eventsAfter(runId, 0, 2);
    expect(page.map((e) => e.sequence)).toEqual([1, 2]);
    expect((await store.eventsAfter(runId, page[1]!.sequence, 2)).map((e) => e.sequence)).toEqual([3]);
  },
  30000,
);

it.each(['sqlite', 'postgres'])(
  'preserves claims, leads and history across reopen and purge on %s',
  async (dialect) => {
    const db = createPoDb(
      dialect === 'postgres'
        ? { connection: await openPgliteConnection() }
        : { database: await openNodeSqliteDatabase(':memory:') },
    );
    handles.push(db);
    const store = await openWorkflowStore({ db });
    const { run } = await admitted(store, launch({ state: { child: 'child-session' } }));
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');
    const reopened = await openWorkflowStore({ db });
    const claims = await Promise.all(
      [store, reopened].map((service) =>
        service.acquireClaim({ resourceKey: 'recover:blog', purpose: 'recovery', fence, ttlMs: 60000 }),
      ),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await reopened.releaseClaim(claims.find(Boolean)!)).toBe(true);
    const { attempt } = await store.admitAttempt({ runId: run.runId, job: 'lead', step: 'draft', retry: 0, fence });
    await store.writeLead({
      runId: run.runId,
      lead: 'lead',
      expectedRevision: 0,
      state: { accepted: true, count: 2 },
      invocations: [{ invocationId: 'child', job: 'review', state: 'running' }],
    });
    // A corrupt invocation must roll back the lead revision and leave the outcome retryable.
    const record = await db.connection.get<{ record: string }>(
      `SELECT record FROM ${prefix}_invocations WHERE invocation_id = 'child'`,
    );
    await db.connection.run(`UPDATE ${prefix}_invocations SET record = 'null' WHERE invocation_id = 'child'`);
    const fail = () => store.recordOutcome(attempt.attemptId, { kind: 'fail', reason: 'blocked' });
    await expect(fail()).rejects.toMatchObject({ code: 'WORKFLOW_STORE_INVALID_ROW' });
    await db.connection.run(
      `UPDATE ${prefix}_invocations SET record = ? WHERE invocation_id = 'child'`,
      record!.record,
    );
    expect(await reopened.readLead(run.runId, 'lead')).toMatchObject({ revision: 1, state: { accepted: true } });
    expect((await fail()).status).toBe('recorded');
    expect(await reopened.readLead(run.runId, 'lead')).toMatchObject({
      state: { accepted: false, count: 2 },
      invocations: [{ state: 'interrupted', endedAt: expect.any(String) }],
    });
    const version = await store.commitArtifactVersion({
      runId: run.runId,
      path: 'report',
      expectedSeq: 0,
      sha: 'a',
      size: 3,
      writer: { job: 'lead', step: 'draft' },
    });
    const ref = { versionId: version.versionId, kind: 'acceptance', owner: 'lead' } as const;
    await store.pinArtifactVersions([ref, ref]);
    await store.createDynamicRun({
      recordId: 'local',
      authorityId: run.authorityId,
      ownerSessionId: run.ownerSessionId,
      source: 'x',
      sourceHash: 'h',
      state: { roots: [] },
      revision: 1,
    });
    expect(await reopened.listDynamicRuns(run.authorityId, 'other')).toEqual([]);
    await db.notifySessionRemoved(run.ownerSessionId);
    expect(await reopened.listDynamicRuns(run.authorityId, run.ownerSessionId)).toMatchObject([{ recordId: 'local' }]);
    expect(await reopened.listArtifactVersions(run.runId)).toEqual([version]);
    expect(await reopened.listRuns({ ...SCOPE, latestPerKey: true, mentioning: 'child-session' })).toEqual([run]);
  },
  30000,
);

describe('PoDbWorkflowStoreService admission', () => {
  it('returns the same run for a retried admission and refuses a changed request', async () => {
    const { store } = await openStore();
    const input = launch();
    const first = await admitted(store, input);

    const retry = await store.admitRun(input);
    expect(retry).toMatchObject({
      status: 'duplicate',
      admissionId: first.admissionId,
      run: { runId: first.run.runId },
    });
    expect(await store.admitRun({ ...input, requestHash: 'hash-2' })).toEqual({ status: 'conflict' });
  });

  it('counts capacity inside the admission so concurrent launches cannot exceed it', async () => {
    const { store } = await openStore();
    const results = await Promise.all(
      ['a', 'b', 'c'].map((runKey) => store.admitRun(launch({ runKey, maxActive: 2 }))),
    );
    expect(results.filter((result) => result.status === 'admitted')).toHaveLength(2);
    expect(results.filter((result) => result.status === 'rejected')).toEqual([
      { status: 'rejected', reason: 'capacity' },
    ]);
  });

  it('keeps capacity per authority and workspace', async () => {
    const { store } = await openStore();
    await admitted(store, launch({ maxActive: 1 }));
    await admitted(store, launch({ authorityId: 'session-b', maxActive: 1 }));
    await admitted(store, launch({ workspaceId: 'other', maxActive: 1 }));
    expect(await store.admitRun(launch({ runKey: 'second', maxActive: 1 }))).toEqual({
      status: 'rejected',
      reason: 'capacity',
    });
  });

  it('refuses a second active run for one key and gives a reused key a new generation', async () => {
    const { store } = await openStore();
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');
    const first = await admitted(store);
    expect(await store.admitRun(launch())).toEqual({ status: 'rejected', reason: 'occupied' });

    await finish(store, fence, first.run.runId);
    const second = await admitted(store);
    expect(second.run).toMatchObject({ lineageId: first.run.lineageId, generation: 2 });
    expect(second.run.runId).not.toBe(first.run.runId);
    // Lineage up to each generation, without parsing either run's JSON columns.
    expect(await store.listLineageRunIds(first.run.runId)).toEqual([first.run.runId]);
    expect(await store.listLineageRunIds(second.run.runId)).toEqual([first.run.runId, second.run.runId]);
    expect(await store.listLineageRunIds('missing')).toEqual([]);
    expect(await store.readRunRevision(second.run.runId)).toBe(second.run.revision);
    expect(await store.readRunRevision('missing')).toBeUndefined();
  });
  it('admits a recovery only while its adopted claim owns the latest failed generation', async () => {
    const { store } = await openStore();
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');
    const { run: first } = await admitted(store);
    await store.updateRun({ runId: first.runId, expectedRevision: 1, fence, lifecycle: 'failed' });
    const resourceKey = 'recover:default/blog';
    const claim = await store.acquireClaim({
      resourceKey,
      purpose: 'recover',
      fence,
      ttlMs: 60_000,
      runId: first.runId,
    });
    if (!claim) throw new Error('Expected recovery claim.');
    const recovery = { resourceKey, claimId: claim.acquisitionId, previousRunId: first.runId, fence };
    const refused = { status: 'rejected', reason: 'recovery-changed' };
    expect(await store.admitRun(launch({ recovery }))).toEqual(refused);
    await store.adoptClaim(claim, fence);
    const { run: second } = await admitted(store, launch({ recovery }));
    expect(second.generation).toBe(2);
    await store.updateRun({ runId: second.runId, expectedRevision: 1, fence, lifecycle: 'failed' });
    expect(await store.admitRun(launch({ recovery }))).toEqual(refused);
    expect(await store.admitRun(launch({ recovery: { ...recovery, previousRunId: second.runId } }))).toEqual(refused);
    expect(await store.latestRun({ ...SCOPE, runKey: first.runKey })).toMatchObject({
      runId: second.runId,
      generation: 2,
    });
  });
});

describe('PoDbWorkflowStoreService process activation', () => {
  it('shares one activation between stores on the same database, including a reloaded module copy', async () => {
    const { db, store } = await openStore();
    const fence = await store.currentActivation(SCOPE.authorityId, 'host');
    const { run } = await admitted(store);
    vi.resetModules();
    const reloaded = await import('../../../src/services/workflowStore');
    expect(reloaded.PoDbWorkflowStoreService).not.toBe(PoDbWorkflowStoreService);
    for (const other of [
      await openWorkflowStore({ db }),
      reloaded.PoDbWorkflowStoreService.attach({ namespace: await workflowNamespace(db) }),
    ]) {
      expect(await other.currentActivation(SCOPE.authorityId, 'host')).toEqual(fence);
    }

    await expect(
      store.updateRun({ runId: run.runId, expectedRevision: 1, fence, state: { cursor: 1 } }),
    ).resolves.toMatchObject({ revision: 2 });
  });

  it('activates separately per owner and per database', async () => {
    const { store } = await openStore();
    const fence = await store.currentActivation(SCOPE.authorityId, 'host');
    expect(await store.currentActivation(SCOPE.authorityId, 'other')).not.toEqual(fence);
    expect(await (await openStore()).store.currentActivation(SCOPE.authorityId, 'host')).not.toEqual(fence);
  });

  it('activates again after something replaced the activation instead of staying fenced', async () => {
    const { store } = await openStore();
    const fence = await store.currentActivation(SCOPE.authorityId, 'host');
    const { run } = await admitted(store);
    await store.activateOwner(SCOPE.authorityId, 'host');

    await expect(
      store.updateRun({ runId: run.runId, expectedRevision: 1, fence, state: { cursor: 1 } }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_STORE_STALE_FENCE' });
    const renewed = await store.currentActivation(SCOPE.authorityId, 'host');
    expect(renewed.fence).toBeGreaterThan(fence.fence);
    await expect(
      store.updateRun({ runId: run.runId, expectedRevision: 1, fence: renewed, state: { cursor: 1 } }),
    ).resolves.toMatchObject({ revision: 2 });
  });
});
describe('PoDbWorkflowStoreService runs', () => {
  it('compares revision and refuses a stale activation', async () => {
    const { store } = await openStore();
    const stale = await store.activateOwner(SCOPE.authorityId, 'host');
    const { run } = await admitted(store);
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');

    await expect(
      store.updateRun({ runId: run.runId, expectedRevision: 1, fence: stale, state: { cursor: 1 } }),
    ).rejects.toMatchObject({
      code: 'WORKFLOW_STORE_STALE_FENCE',
    });
    const updated = await store.updateRun({
      runId: run.runId,
      expectedRevision: 1,
      fence,
      state: { cursor: 1 },
      event: { kind: 'progress', payload: { cursor: 1 } },
    });
    expect(updated).toMatchObject({ revision: 2, state: { cursor: 1 } });
    await expect(store.updateRun({ runId: run.runId, expectedRevision: 1, fence, state: {} })).rejects.toMatchObject({
      code: 'WORKFLOW_STORE_REVISION_CONFLICT',
    });
  });

  it('refuses a fence from another authority on a shared database', async () => {
    const { store } = await openStore();
    const { run } = await admitted(store);
    const foreign = await store.activateOwner('session-b', 'host');
    await expect(
      store.updateRun({ runId: run.runId, expectedRevision: 1, fence: foreign, state: {} }),
    ).rejects.toMatchObject({
      code: 'WORKFLOW_STORE_STALE_FENCE',
    });
  });

  it('never runs a finished run again', async () => {
    const { store } = await openStore();
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');
    const { run } = await admitted(store);
    const finished = await finish(store, fence, run.runId);
    await expect(
      store.updateRun({ runId: run.runId, expectedRevision: finished.revision, fence, lifecycle: 'running' }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_STORE_INVALID_STATE' });
  });

  it('hides tombstoned history but keeps admission and events', async () => {
    const { store } = await openStore();
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');
    const input = launch();
    const { run } = await admitted(store, input);
    await finish(store, fence, run.runId);
    await store.tombstoneRun(run.runId);

    expect(await store.listRuns(SCOPE)).toEqual([]);
    expect(await store.listRuns({ ...SCOPE, includeTombstoned: true })).toHaveLength(1);
    expect(await store.admitRun(input)).toMatchObject({ status: 'duplicate' });
    expect((await store.eventsAfter(run.runId, 0)).length).toBeGreaterThan(0);
  });
  it('rolls back the run update when a later write in the same transaction fails', async () => {
    const { store } = await openStore();
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');
    const { run } = await admitted(store);
    const before = await store.eventsAfter(run.runId, 0);
    const unserializable: Record<string, unknown> = {};
    unserializable.self = unserializable;

    // The run UPDATE has already executed when the event payload fails to serialize.
    await expect(
      store.updateRun({
        runId: run.runId,
        expectedRevision: 1,
        fence,
        state: { cursor: 9 },
        event: { kind: 'x', payload: unserializable },
      }),
    ).rejects.toThrow(TypeError);
    expect(await store.eventsAfter(run.runId, 0)).toEqual(before);
    expect(await store.readRun(run.runId)).toMatchObject({ revision: 1, state: {} });
  });
});

describe('PoDbWorkflowStoreService latest runs per key', () => {
  /** Two generations of one key, the second finished first so the key can be reused. */
  async function generations(runKey: string, workspaceId = SCOPE.workspaceId) {
    const { db, store } = await openStore();
    return { db, store, ...(await twoGenerations(store, runKey, workspaceId)) };
  }
  async function twoGenerations(store: PoDbWorkflowStoreService, runKey: string, workspaceId = SCOPE.workspaceId) {
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');
    const { run: first } = await admitted(store, launch({ runKey, workspaceId }));
    await finish(store, fence, first.runId);
    const { run: second } = await admitted(store, launch({ runKey, workspaceId }));
    return { fence, first, second };
  }
  const ids = (runs: readonly { runId: string }[]) => runs.map((run) => run.runId);
  const latest = { authorityId: SCOPE.authorityId, latestPerKey: true };

  it('keeps the newest generation by created_at, then generation, per workspace and key', async () => {
    const { db, store, first, second } = await generations('clock');
    // A later generation stamped earlier still loses to the earlier generation, as the JS pass did.
    await db.connection.run(`UPDATE ${prefix}_runs SET created_at = 1 WHERE run_id = ?`, second.runId);
    const tie = await twoGenerations(store, 'tie');
    await db.connection.run(
      `UPDATE ${prefix}_runs SET created_at = 5 WHERE run_id IN (?, ?)`,
      tie.first.runId,
      tie.second.runId,
    );
    const other = await twoGenerations(store, 'clock', 'other');
    const tombstoned = await twoGenerations(store, 'tombstoned');
    await finish(store, tombstoned.fence, tombstoned.second.runId);
    await store.tombstoneRun(tombstoned.second.runId);
    await admitted(store, launch({ authorityId: 'session-b', runKey: 'clock' }));

    // Newest first; another authority's run under the same key never appears.
    expect(ids(await store.listRuns(latest))).toEqual([
      tombstoned.first.runId,
      other.second.runId,
      first.runId,
      tie.second.runId,
    ]);
    expect(ids(await store.listRuns({ ...latest, workspaceId: 'other' }))).toEqual([other.second.runId]);
    expect(new Set(ids(await store.listRuns({ ...latest, includeTombstoned: true })))).toEqual(
      new Set([first.runId, tie.second.runId, other.second.runId, tombstoned.second.runId]),
    );
    // Filters apply before ranking, so an older completed generation wins over a newer running one.
    expect(new Set(ids(await store.listRuns({ ...latest, lifecycle: 'completed' })))).toEqual(
      new Set([first.runId, tie.first.runId, other.first.runId, tombstoned.first.runId]),
    );
  });

  it('breaks a created_at and generation tie by the higher run_id', async () => {
    const { db, store, first, second } = await generations('blog');
    const { generation } = (await db.connection.get<{ generation: number }>(
      `SELECT generation FROM ${prefix}_runs WHERE run_id = ?`,
      first.runId,
    ))!;
    // The lineage index is unique per generation, so the tied row moves to its own lineage.
    await db.connection.run(
      `UPDATE ${prefix}_runs SET lineage_id = 'tied', generation = ?, created_at = 5 WHERE run_id = ?`,
      generation,
      second.runId,
    );
    await db.connection.run(`UPDATE ${prefix}_runs SET created_at = 5 WHERE run_id = ?`, first.runId);

    expect(ids(await store.listRuns(latest))).toEqual([first.runId > second.runId ? first.runId : second.runId]);
  });

  it('filters latest rows by a mention without reviving an older generation that mentions it', async () => {
    const { db, store, first, second } = await generations('blog');
    const mention = await twoGenerations(store, 'prompted');
    const state = (runId: string, value: unknown) =>
      db.connection.run(`UPDATE ${prefix}_runs SET state = ? WHERE run_id = ?`, JSON.stringify(value), runId);
    await state(first.runId, { record: { admission: { ownerSessionId: 'parent' } } });
    await state(mention.second.runId, { record: { prompt: 'Report back to parent when done.' } });

    expect(ids(await store.listRuns({ ...latest, mentioning: 'parent' }))).toEqual([mention.second.runId]);
    // An ID that JSON would escape cannot be matched verbatim, so the prefilter is skipped.
    expect(new Set(ids(await store.listRuns({ ...latest, mentioning: 'pa"rent' })))).toEqual(
      new Set([second.runId, mention.second.runId]),
    );
  });

  it('returns every generation in the existing order without latestPerKey', async () => {
    const { store, first, second } = await generations('blog');
    expect(ids(await store.listRuns(SCOPE))).toEqual([second.runId, first.runId]);
  });
});

describe('PoDbWorkflowStoreService claims', () => {
  it('lets a stale holder neither keep nor release a newer claim', async () => {
    const { store } = await openStore();
    const old = await store.activateOwner(SCOPE.authorityId, 'host');
    const claim = await store.acquireClaim({ resourceKey: 'recover:blog', purpose: 'recovery', fence: old, ttlMs: 0 });
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');

    const newer = await store.acquireClaim({ resourceKey: 'recover:blog', purpose: 'recovery', fence, ttlMs: 60_000 });
    expect(newer).toBeDefined();
    expect(await store.releaseClaim({ ...claim!, resourceKey: 'recover:blog' })).toBe(false);
    await expect(store.adoptClaim(claim!, old)).rejects.toMatchObject({ code: 'WORKFLOW_STORE_STALE_FENCE' });
    expect(
      await store.acquireClaim({ resourceKey: 'recover:blog', purpose: 'recovery', fence, ttlMs: 1 }),
    ).toBeUndefined();
    expect(await store.releaseClaim(newer!)).toBe(true);
  });

  it('keeps an expired adopted claim while its adopter is the current activation', async () => {
    const { store } = await openStore();
    const fence = await store.activateOwner(SCOPE.authorityId, 'host');
    const claim = await store.acquireClaim({ resourceKey: 'recover:blog', purpose: 'recovery', fence, ttlMs: 0 });
    await store.adoptClaim(claim!, fence);
    expect(
      await store.acquireClaim({ resourceKey: 'recover:blog', purpose: 'recovery', fence, ttlMs: 1 }),
    ).toBeUndefined();

    const replacement = await store.activateOwner(SCOPE.authorityId, 'host');
    expect(
      await store.acquireClaim({ resourceKey: 'recover:blog', purpose: 'recovery', fence: replacement, ttlMs: 1 }),
    ).toBeDefined();
  });
});

describe('PoDbWorkflowStoreService attempts', () => {
  async function running() {
    const opened = await openStore();
    const fence = await opened.store.activateOwner(SCOPE.authorityId, 'host');
    const { run } = await admitted(opened.store);
    const identity = {
      runId: run.runId,
      job: 'draft',
      step: 'write',
      retry: 1,
      fence,
      allowedRestartTargets: ['draft'],
    };
    return { ...opened, fence, run, identity };
  }

  it('replays a settled attempt and never re-admits its effect', async () => {
    const { store, fence, identity } = await running();
    const first = await store.admitAttempt(identity);
    expect(first.status).toBe('admitted');
    await store.settleAttempt(first.attempt.attemptId, { exitCode: 0 }, fence);

    expect(await store.admitAttempt(identity)).toMatchObject({
      status: 'replay',
      attempt: { result: { exitCode: 0 } },
    });
  });

  it('marks an unsettled attempt uncertain after restart instead of retrying it', async () => {
    const { store, identity } = await running();
    await store.admitAttempt(identity);
    const restarted = await store.activateOwner(SCOPE.authorityId, 'host');
    expect(await store.admitAttempt({ ...identity, fence: restarted })).toMatchObject({
      status: 'uncertain',
      attempt: { state: 'uncertain' },
    });
  });

  it('keys attempts by run generation so a reused run key cannot replay an older result', async () => {
    const { store, fence, run, identity } = await running();
    const first = await store.admitAttempt(identity);
    await store.settleAttempt(first.attempt.attemptId, { exitCode: 0 }, fence);
    await finish(store, fence, run.runId);

    const next = await admitted(store);
    expect(await store.admitAttempt({ ...identity, runId: next.run.runId })).toMatchObject({ status: 'admitted' });
  });

  it('records outcomes idempotently, lets fail replace a complete intent, and refuses everything else', async () => {
    const { store, identity } = await running();
    const { attempt } = await store.admitAttempt(identity);

    expect(await store.recordOutcome(attempt.attemptId, { kind: 'complete', summary: 'done' })).toMatchObject({
      status: 'recorded',
    });
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'complete', summary: 'done' })).toMatchObject({
      status: 'unchanged',
    });
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'fail', reason: 'broken' })).toMatchObject({
      status: 'recorded',
      attempt: { outcome: { kind: 'fail', reason: 'broken' } },
    });
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'complete' })).toMatchObject({ status: 'conflict' });
  });

  it('accepts fix only for an allowed restart target', async () => {
    const { store, identity } = await running();
    const { attempt } = await store.admitAttempt(identity);
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'fix', restartFrom: 'publish', reason: 'x' })).toEqual({
      status: 'refused',
      reason: 'restart-target',
    });
    expect(
      await store.recordOutcome(attempt.attemptId, { kind: 'fix', restartFrom: 'draft', reason: 'x' }),
    ).toMatchObject({
      status: 'recorded',
    });
  });

  it('lets only the bound session record an outcome', async () => {
    const { store, fence, identity } = await running();
    const { attempt } = await store.admitAttempt(identity);
    // Before any session is bound, no session may decide the attempt.
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'complete' }, 'step-session')).toEqual({
      status: 'refused',
      reason: 'foreign-session',
    });
    await store.bindAttemptSession(attempt.attemptId, 'step-session', fence);
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'complete' }, 'other-session')).toEqual({
      status: 'refused',
      reason: 'foreign-session',
    });
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'complete' }, 'step-session')).toMatchObject({
      status: 'recorded',
      attempt: { sessionId: 'step-session', outcome: { kind: 'complete' } },
    });
  });

  it('fences outcomes and nudges once the attempt settles', async () => {
    const { store, fence, identity } = await running();
    const { attempt } = await store.admitAttempt(identity);
    await store.bindAttemptSession(attempt.attemptId, 'step-session', fence);
    await store.recordOutcome(attempt.attemptId, { kind: 'complete' }, 'step-session');
    await store.settleAttempt(attempt.attemptId, { exitCode: 0 }, fence);
    // A late tool call cannot turn a settled complete into a fail.
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'fail', reason: 'late' }, 'step-session')).toEqual({
      status: 'refused',
      reason: 'not-running',
    });
    expect(await store.recordNudge(attempt.attemptId, 3)).toBe(false);
    expect(await store.readAttempt(attempt.attemptId)).toMatchObject({ outcome: { kind: 'complete' }, nudges: 0 });
  });

  it('counts nudges up to the cap', async () => {
    const { store, identity } = await running();
    const { attempt } = await store.admitAttempt(identity);
    const nudges = await Promise.all([1, 2, 3].map(() => store.recordNudge(attempt.attemptId, 2)));
    expect(nudges.filter(Boolean)).toHaveLength(2);
    expect(await store.readAttempt(attempt.attemptId)).toMatchObject({ nudges: 2 });
  });
  it('keeps a parked attempt and admits exactly one resume per epoch', async () => {
    const { store, fence, identity } = await running();
    const { attempt } = await store.admitAttempt(identity);
    await store.bindAttemptSession(attempt.attemptId, 'step-session', fence);
    const parked = await store.parkAttempt(attempt.attemptId, { approvalId: 'approval-1' }, fence);
    expect(parked).toMatchObject({ state: 'parked', resumeEpoch: 0, sessionId: 'step-session' });
    expect(await store.admitAttempt(identity)).toMatchObject({ status: 'parked' });
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'complete' })).toEqual({
      status: 'refused',
      reason: 'not-running',
    });
    await expect(store.settleAttempt(attempt.attemptId, {}, fence)).rejects.toMatchObject({
      code: 'WORKFLOW_STORE_INVALID_STATE',
    });

    const wakes = await Promise.all([
      store.admitResume(attempt.attemptId, 0, fence),
      store.admitResume(attempt.attemptId, 0, fence),
    ]);
    expect(wakes.filter(Boolean)).toHaveLength(1);
    expect(wakes.find(Boolean)).toMatchObject({ state: 'running', resumeEpoch: 1, wait: { approvalId: 'approval-1' } });
  });

  it('refuses attempt writes from a stale activation', async () => {
    const { store, identity } = await running();
    const { attempt } = await store.admitAttempt(identity);
    await store.activateOwner(SCOPE.authorityId, 'host');
    await expect(store.settleAttempt(attempt.attemptId, {}, identity.fence)).rejects.toMatchObject({
      code: 'WORKFLOW_STORE_STALE_FENCE',
    });
  });
});

describe('PoDbWorkflowStoreService events', () => {
  it('orders events per run and makes keyed appends idempotent', async () => {
    const { store } = await openStore();
    const { run } = await admitted(store);
    const first = await store.appendEvent(run.runId, { kind: 'progress', operationKey: 'op-1', payload: { n: 1 } });
    const again = await store.appendEvent(run.runId, { kind: 'progress', operationKey: 'op-1', payload: { n: 2 } });
    await store.appendEvent(run.runId, { kind: 'terminal' });

    expect(again).toEqual(first);
    const events = await store.eventsAfter(run.runId, 0);
    expect(events.map((event) => [event.sequence, event.kind])).toEqual([
      [1, 'admitted'],
      [2, 'progress'],
      [3, 'terminal'],
    ]);
    expect((await store.eventsAfter(run.runId, 2)).map((event) => event.kind)).toEqual(['terminal']);
  });
});

describe('PoDbWorkflowStoreService managed leads', () => {
  async function lead() {
    const opened = await openStore();
    const fence = await opened.store.activateOwner(SCOPE.authorityId, 'host');
    const { run } = await admitted(opened.store);
    const { attempt } = await opened.store.admitAttempt({
      runId: run.runId,
      job: 'lead',
      step: 'draft',
      retry: 0,
      fence,
    });
    const write = (
      expectedRevision: number,
      state: Record<string, unknown>,
      extra: { acceptAttemptId?: string } = {},
    ) =>
      opened.store.writeLead({
        runId: run.runId,
        lead: 'lead',
        expectedRevision,
        state,
        invocations: [{ invocationId: 'child-1', job: 'review', state: 'running' }],
        ...extra,
      });
    return { ...opened, fence, run, attempt, write };
  }

  it('writes by compare-and-set and keeps invocations as rows', async () => {
    const { store, run, write } = await lead();
    expect((await write(0, { continuations: 0 })).revision).toBe(1);
    await expect(write(0, { continuations: 1 })).rejects.toMatchObject({ code: 'WORKFLOW_STORE_REVISION_CONFLICT' });
    expect(await store.readLead(run.runId, 'lead')).toMatchObject({
      revision: 1,
      state: { continuations: 0 },
      invocations: [{ invocationId: 'child-1', state: 'running' }],
    });
    expect((await store.listLeads(run.runId)).map((item) => item.lead)).toEqual(['lead']);
  });

  it('carries a lead to the next generation of its lineage', async () => {
    const { store, fence, run, write } = await lead();
    await write(0, { continuations: 2 });
    await finish(store, fence, run.runId);
    const next = await admitted(store);
    expect(await store.readLead(next.run.runId, 'lead')).toMatchObject({
      runId: run.runId,
      state: { continuations: 2 },
    });
  });

  it('revokes the lead in the fail transaction so a prepared acceptance is refused', async () => {
    const { store, run, attempt, write } = await lead();
    await write(0, { accepted: false });
    expect((await store.recordOutcome(attempt.attemptId, { kind: 'fail', reason: 'blocked' })).status).toBe('recorded');
    await expect(write(1, { accepted: true }, { acceptAttemptId: attempt.attemptId })).rejects.toMatchObject({
      code: 'WORKFLOW_STORE_REVISION_CONFLICT',
    });
    await expect(write(2, { accepted: true }, { acceptAttemptId: attempt.attemptId })).rejects.toMatchObject({
      code: 'WORKFLOW_STORE_INVALID_STATE',
    });
    expect(await store.readLead(run.runId, 'lead')).toMatchObject({
      revision: 2,
      state: { accepted: false },
      invocations: [{ invocationId: 'child-1', state: 'interrupted', endedAt: expect.any(String) }],
    });
  });

  it('refuses a fail after the attempt was accepted', async () => {
    const { store, attempt, write } = await lead();
    await write(0, { accepted: true }, { acceptAttemptId: attempt.attemptId });
    expect(await store.recordOutcome(attempt.attemptId, { kind: 'fail', reason: 'late' })).toEqual({
      status: 'refused',
      reason: 'not-running',
    });
    expect((await store.readAttempt(attempt.attemptId))?.outcome).toBeUndefined();
  });
});

describe('PoDbWorkflowStoreService artifact versions', () => {
  async function lineage() {
    const opened = await openStore();
    const fence = await opened.store.activateOwner(SCOPE.authorityId, 'host');
    const { run } = await admitted(opened.store);
    const commit = (expectedSeq: number, sha: string, extra: { runId?: string; objectKey?: string } = {}) =>
      opened.store.commitArtifactVersion({
        runId: extra.runId ?? run.runId,
        path: 'draft.md',
        expectedSeq,
        sha,
        size: 3,
        objectKey: extra.objectKey ?? `.workflow/versions/draft.md/${expectedSeq + 1}-${sha}`,
        writer: { job: 'write', step: 'draft' },
      });
    return { ...opened, fence, run, commit };
  }

  it('moves the head by compare-and-set and keeps history across generations', async () => {
    const { store, fence, run, commit } = await lineage();
    const first = await commit(0, 'a');
    await expect(commit(0, 'b')).rejects.toMatchObject({ code: 'WORKFLOW_STORE_REVISION_CONFLICT' });
    await finish(store, fence, run.runId);
    const next = await admitted(store);
    const second = await commit(1, 'b', { runId: next.run.runId });
    expect(second).toMatchObject({ seq: 2, runId: next.run.runId, writer: { job: 'write', step: 'draft' } });
    expect((await store.listArtifactHeads(run.runId)).map((head) => head.versionId)).toEqual([second.versionId]);
    expect((await store.listArtifactVersions(next.run.runId, 'draft.md')).map((item) => item.seq)).toEqual([1, 2]);
    expect(await store.readArtifactVersion(first.versionId)).toMatchObject({ sha: 'a', swept: false });
  });

  it('sweeps only versions no head or reference keeps, and keeps shared objects', async () => {
    const { store, commit } = await lineage();
    const first = await commit(0, 'a');
    const second = await commit(1, 'b');
    const third = await commit(2, 'a', { objectKey: first.objectKey });
    await commit(3, 'c');
    const candidates = async () =>
      (await store.unreferencedArtifactVersions(first.runId)).map((item) => item.versionId);
    expect((await candidates()).sort()).toEqual([first.versionId, second.versionId, third.versionId].sort());
    await store.pinArtifactVersions([{ versionId: third.versionId, kind: 'acceptance', owner: 'lead' }]);
    expect(await candidates()).toEqual([second.versionId]);
    await store.pinArtifactVersions([{ versionId: second.versionId, kind: 'verdict', owner: 'criterion-1' }]);
    await store.pinArtifactVersions([{ versionId: second.versionId, kind: 'verdict', owner: 'criterion-1' }]);
    expect(await candidates()).toEqual([]);
  });

  it('tombstones swept versions so they are never candidates again', async () => {
    const { store, commit } = await lineage();
    const first = await commit(0, 'a');
    await commit(1, 'b');
    await store.markArtifactVersionsSwept([first.versionId]);
    expect(await store.unreferencedArtifactVersions(first.runId)).toEqual([]);
    expect(await store.readArtifactVersion(first.versionId)).toMatchObject({ swept: true });
  });

  it('stores an assignment once and refuses a changed reuse of its ID', async () => {
    const { store, run } = await lineage();
    const input = {
      runId: run.runId,
      assignmentId: 'variant-01',
      invocationId: 'child-1',
      job: 'variant',
      descriptor: { inputs: { brief: 'version-1' }, outputs: ['variant.md'] },
    };
    const stored = await store.writeAssignment(input);
    expect(
      await store.writeAssignment({
        ...input,
        descriptor: { outputs: ['variant.md'], inputs: { brief: 'version-1' } },
      }),
    ).toEqual(stored);
    await expect(
      store.writeAssignment({ ...input, descriptor: { inputs: { brief: 'version-2' } } }),
    ).rejects.toMatchObject({
      code: 'WORKFLOW_STORE_INVALID_STATE',
    });
    expect(await store.readAssignment(run.runId, 'variant-01')).toEqual(stored);
  });
});

describe('PoDbWorkflowStoreService dynamic workflows', () => {
  const create = { recordId: 'record', authorityId: 'session-a', ownerSessionId: 'owner', revision: 1 };

  it('keeps the source immutable, scopes listing and never moves the revision backwards', async () => {
    const { store } = await openStore();
    await store.createDynamicRun({ ...create, source: 'original', sourceHash: 'h1', state: { roots: [] } });
    await store.createDynamicRun({
      ...create,
      recordId: 'other',
      ownerSessionId: 'someone-else',
      source: 'x',
      sourceHash: 'x',
      state: { roots: [] },
    });
    await store.updateDynamicRun({
      recordId: 'record',
      status: 'interrupted',
      state: { roots: [], step: 2 },
      revision: 5,
    });
    await store.updateDynamicRun({ recordId: 'record', status: 'running', state: { roots: [], step: 1 }, revision: 4 });
    expect(await store.readDynamicRun('record')).toEqual({
      ...create,
      source: 'original',
      sourceHash: 'h1',
      status: 'interrupted',
      state: { roots: [], step: 2 },
      revision: 5,
    });
    expect((await store.listDynamicRuns('session-a', 'owner')).map((run) => run.recordId)).toEqual(['record']);
    expect((await store.listDynamicRuns('session-a')).map((run) => run.recordId)).toEqual(['record', 'other']);
    expect(await store.listDynamicRuns('session-b')).toEqual([]);
    await expect(
      store.createDynamicRun({ ...create, source: 'replaced', sourceHash: 'h2', state: { roots: [] } }),
    ).rejects.toThrow();
    expect((await store.readDynamicRun('record'))?.source).toBe('original');
  });

  it('records intent before the effect and settles it once', async () => {
    const { store } = await openStore();
    const key = { recordId: 'record', ordinal: 0, path: '[{"stepId":"leaf"}]', kind: 'output' as const, callIndex: 0 };
    expect(await store.beginDynamicStep(key)).toEqual({ ...key, state: 'started' });
    expect(await store.beginDynamicStep(key)).toEqual({ ...key, state: 'started' });
    await store.settleDynamicStep({ ...key, result: { answer: 1 } });
    // A settled row is final: a late duplicate settlement cannot replace its result.
    await store.settleDynamicStep({ ...key, result: { answer: 2 } });
    const agent = { ...key, kind: 'agent' as const, promptHash: 'ask' };
    await store.beginDynamicStep(agent);
    await store.settleDynamicStep({ ...agent, result: 'run-1' });
    const unserializable = { ...key, path: '[{"stepId":"other"}]' };
    await store.beginDynamicStep(unserializable);
    await store.discardDynamicStep(unserializable);
    expect(await store.listDynamicSteps('record')).toEqual([
      { ...agent, state: 'completed', result: 'run-1' },
      { ...key, state: 'completed', result: { answer: 1 } },
    ]);
  });

  it('queries dynamic run revision high-water mark and filters by status', async () => {
    const { store } = await openStore();
    expect(await store.maxDynamicRunRevision('authority-a')).toBe(0);
    expect(await store.maxDynamicRunRevision('authority-a', 'owner')).toBe(0);
    const base = {
      authorityId: 'authority-a',
      ownerSessionId: 'owner',
      source: 's',
      sourceHash: 'h',
      state: { roots: [] },
    };
    await store.createDynamicRun({ ...base, recordId: 'done', revision: 12 });
    await store.updateDynamicRun({ recordId: 'done', status: 'completed', state: { roots: [] }, revision: 12 });
    await store.createDynamicRun({ ...base, recordId: 'active', revision: 4 });
    await store.createDynamicRun({ ...base, recordId: 'paused', revision: 6 });
    await store.updateDynamicRun({ recordId: 'paused', status: 'interrupted', state: { roots: [] }, revision: 6 });
    await store.createDynamicRun({ ...base, ownerSessionId: 'other', recordId: 'other-done', revision: 30 });
    expect(await store.maxDynamicRunRevision('authority-a', 'owner')).toBe(12);
    expect(await store.maxDynamicRunRevision('authority-a')).toBe(30);
    expect((await store.listDynamicRuns('authority-a', 'owner', [])).map((run) => run.recordId)).toEqual([]);
    expect(
      (await store.listDynamicRuns('authority-a', 'owner', ['running', 'interrupted'])).map((run) => run.recordId),
    ).toEqual(['active', 'paused']);
    expect(
      (await store.listDynamicRuns('authority-a', undefined, ['running', 'interrupted'])).map((run) => run.recordId),
    ).toEqual(['active', 'paused', 'other-done']);
  });
});
