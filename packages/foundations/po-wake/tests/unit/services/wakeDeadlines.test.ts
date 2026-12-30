import { scopedNamespace } from '@agimon-ai/po-db/testing';

import migrations from '../../../generated/migrations';
const [migration] = migrations;

import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it } from 'vitest';

import { removeWakeSession } from '../../../src/services/wakeDeadlines';
import { openWakeDeadlines } from './openWakeDeadlines';

const owner = { workspaceId: 'w', sessionId: 's' };

it('preserves deadline owner and request IDs on PostgreSQL', async () => {
  const db = await createTestPoDb(await openPgliteConnection());
  try {
    const store = await openWakeDeadlines(db);
    await store.plan(owner, { at: 10, prompt: 'check build', origin: 'agent', profile: null });
    const row = await store.planned(owner);
    expect.assert(row);
    expect(row).toMatchObject({ ...owner, requestId: expect.stringMatching(/^wake-/) });
    await store.ensureStartupReminder(owner, 1);
    expect(await store.list(owner)).toEqual([row]);
    expect(await store.due(10)).toEqual([row]);
    expect(await store.current(row)).toBe(true);
    await store.complete(row);
    expect(await store.due(10)).toEqual([]);
    const rebound = await openWakeDeadlines(db);
    await rebound.setPlanner({ thinkingLevel: 'high' }, {});
    await expect(rebound.setPlanner({}, {})).rejects.toThrow('changed since the review');
    expect(await rebound.planner()).toEqual({ thinkingLevel: 'high' });
    await rebound.schedule(owner, 'routine', Date.now());
    await db.notifySessionRemoved(owner.sessionId);
    const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
    const stop = await scopedNamespace(namespace).onSessionRemoved(removeWakeSession);
    expect(await rebound.list(owner)).toEqual([]);
    stop();
  } finally {
    await db.close();
  }
}, 30_000);

it('lets a model plan replace only a model plan', async () => {
  const db = await createTestPoDb();
  try {
    const store = await openWakeDeadlines(db);
    expect(await store.plan(owner, { at: 1, prompt: 'model', origin: 'model', profile: 'p' })).toBe(true);
    expect(await store.plan(owner, { at: 2, prompt: 'model 2', origin: 'model', profile: 'p' })).toBe(true);
    expect(await store.plan(owner, { at: 3, prompt: 'agent', origin: 'agent', profile: 'p' })).toBe(true);
    expect(await store.plan(owner, { at: 4, prompt: 'late model', origin: 'model', profile: 'p' })).toBe(false);
    await store.dropModelPlan(owner);
    expect(await store.planned(owner)).toMatchObject({ at: 3, prompt: 'agent', origin: 'agent', profile: 'p' });
  } finally {
    await db.close();
  }
});

it('keeps one host-wide planner choice and clears it with an empty object', async () => {
  const db = await createTestPoDb();
  try {
    const store = await openWakeDeadlines(db);
    expect(await store.planner()).toEqual({});
    await store.setPlanner({ model: 'openai/gpt-5-mini', thinkingLevel: 'medium' }, {});
    await store.setPlanner({ thinkingLevel: 'high' }, { thinkingLevel: 'medium', model: 'openai/gpt-5-mini' });
    expect(await store.planner()).toEqual({ thinkingLevel: 'high' });
    await expect(store.setPlanner({}, { thinkingLevel: 'medium' })).rejects.toThrow('changed since the review');
    await expect(store.setPlanner({ model: 'other/model' }, {})).rejects.toThrow('changed since the review');
    expect(await store.planner()).toEqual({ thinkingLevel: 'high' });
    await store.setPlanner({}, { thinkingLevel: 'high' });
    await expect(store.setPlanner({ model: 'stale/model' }, { thinkingLevel: 'high' })).rejects.toThrow(
      'changed since the review',
    );
    expect(await store.planner()).toEqual({});
  } finally {
    await db.close();
  }
});

it('keeps one host-wide evaluator choice alongside planner with CAS and deletes on empty', async () => {
  const db = await createTestPoDb();
  try {
    const store = await openWakeDeadlines(db);
    await store.setPlanner({ model: 'openai/gpt-5-mini', thinkingLevel: 'low' }, {});
    expect(await store.evaluator()).toEqual({});
    await store.setEvaluator(
      { enabled: false, model: 'openai/gpt-5-nano', thinkingLevel: 'medium', maxTurns: 8, timeoutMs: 60_000 },
      {},
    );
    expect(await store.planner()).toEqual({ model: 'openai/gpt-5-mini', thinkingLevel: 'low' });
    expect(await store.evaluator()).toEqual({
      enabled: false,
      model: 'openai/gpt-5-nano',
      thinkingLevel: 'medium',
      maxTurns: 8,
      timeoutMs: 60_000,
    });
    await expect(store.setEvaluator({ enabled: true }, {})).rejects.toThrow('changed since the review');
    await store.setEvaluator(
      { maxTurns: 10 },
      { enabled: false, model: 'openai/gpt-5-nano', thinkingLevel: 'medium', maxTurns: 8, timeoutMs: 60_000 },
    );
    expect(await store.evaluator()).toEqual({ maxTurns: 10 });
    await expect(store.setEvaluator({}, { maxTurns: 8 })).rejects.toThrow('changed since the review');
    await store.setEvaluator({}, { maxTurns: 10 });
    expect(await store.evaluator()).toEqual({});
    expect(
      await db.database.get(`SELECT value FROM ${migration.prefix}_settings WHERE key = 'evaluator'`),
    ).toBeUndefined();
    expect(await store.planner()).toEqual({ model: 'openai/gpt-5-mini', thinkingLevel: 'low' });
  } finally {
    await db.close();
  }
});

it('drops only a purged session deadlines and tolerates a replay', async () => {
  const db = await createTestPoDb();
  try {
    const store = await openWakeDeadlines(db);
    const other = { workspaceId: 'w', sessionId: 'other' };
    await store.schedule(owner, 'reminder', 10);
    await store.schedule(other, 'reminder', 20);
    await removeWakeSession('s', scopedNamespace(db.namespace(migration.prefix, migration)));
    await removeWakeSession('s', scopedNamespace(db.namespace(migration.prefix, migration)));
    expect(await store.list(owner)).toEqual([]);
    expect(await store.list(other)).toHaveLength(1);
  } finally {
    await db.close();
  }
});

it(`ignores unrelated legacy rows in ${migration.prefix}_settings without failing`, async () => {
  const db = await createTestPoDb();
  try {
    const store = await openWakeDeadlines(db);
    await db.database.run(
      `INSERT INTO ${migration.prefix}_settings (key, value) VALUES ('legacy_unused', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      JSON.stringify({ stage: 'disabled' }),
    );
    expect(await store.planner()).toEqual({});
    expect(await store.evaluator()).toEqual({});
    await store.setEvaluator({ steeringPacketEnabled: false }, {});
    expect(await store.evaluator()).toEqual({ steeringPacketEnabled: false });
  } finally {
    await db.close();
  }
});
