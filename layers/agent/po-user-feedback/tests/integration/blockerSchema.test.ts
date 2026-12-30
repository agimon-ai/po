import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { describe, expect, it, onTestFinished } from 'vitest';

import bundles, { models } from '../../generated/migrations';
import { FEEDBACK_DB_OWNER } from '../../src/constants/feedback';
const [feedback] = bundles;

/** The real migration path: ownership, prefix guard, ledger and older-reader rules included. */
const namespace = async (dialect: 'sqlite' | 'postgres') => {
  const db = await createTestPoDb(dialect === 'sqlite' ? ':memory:' : await openPgliteConnection());
  onTestFinished(() => db.close());
  return db.namespace(feedback.prefix, { ownerPackage: FEEDBACK_DB_OWNER });
};
type DbConnection = Awaited<ReturnType<typeof namespace>>['connection'];

const insert = (db: DbConnection, table: string, row: Record<string, unknown>) => {
  const columns = Object.keys(row);
  return db.run(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    ...(Object.values(row) as never[]),
  );
};
const blocker = (patch: Record<string, unknown> = {}) => ({
  blocker_id: 'b1',
  revision: 1,
  session_id: 's1',
  request_id: 'r1',
  action: 'Publish the page',
  tried_json: '[]',
  decision_needed: 'May I publish?',
  questions_json: '[]',
  state: 'open',
  created_at: 1_797_926_400_000,
  updated_at: 1_797_926_400_000,
  ...patch,
});
const send = (patch: Record<string, unknown> = {}) => ({
  blocker_id: 'b1',
  send_number: 1,
  blocker_revision: 1,
  asked_at: 1_797_926_400_000,
  ...patch,
});
const finished = { state: 'answered', outcome_by: 'owner', finished_at: 2 };

describe.each(['sqlite', 'postgres'] as const)('blocker tables on %s', { timeout: 30_000 }, (dialect) => {
  const database = async () => {
    const owned = await namespace(dialect);
    await owned.migrate(feedback.migrations, models);
    return owned.connection;
  };

  it('keeps blockers, finished blockers and their sends', async () => {
    const db = await database();
    await insert(db, `${feedback.prefix}_blockers`, blocker());
    await insert(
      db,
      `${feedback.prefix}_blockers`,
      blocker({ blocker_id: 'b2', request_id: 'r2', ...finished, delivered_at: 3 }),
    );
    await insert(
      db,
      `${feedback.prefix}_blocker_sends`,
      send({ asked_position_id: 'p1', asked_tenure: 1, moves_up_at: 9 }),
    );
    await insert(db, `${feedback.prefix}_blocker_sends`, send({ send_number: 2 }));
    expect(
      await db.all(`SELECT blocker_id, state, created_at FROM ${feedback.prefix}_blockers ORDER BY blocker_id`),
    ).toEqual([
      { blocker_id: 'b1', state: 'open', created_at: 1_797_926_400_000 },
      { blocker_id: 'b2', state: 'answered', created_at: 1_797_926_400_000 },
    ]);
  });

  it.each<[string, string, Record<string, unknown>]>([
    ['the same request twice', `${feedback.prefix}_blockers`, blocker({ blocker_id: 'b2' })],
    [
      'an unknown state',
      `${feedback.prefix}_blockers`,
      blocker({ request_id: 'r2', blocker_id: 'b2', state: 'expired' }),
    ],
    [
      'an open blocker with an outcome',
      `${feedback.prefix}_blockers`,
      blocker({ blocker_id: 'b2', request_id: 'r2', outcome_by: 'owner' }),
    ],
    [
      'a finished blocker without an outcome',
      `${feedback.prefix}_blockers`,
      blocker({ blocker_id: 'b2', request_id: 'r2', state: 'answered' }),
    ],
    [
      'delivery before an outcome',
      `${feedback.prefix}_blockers`,
      blocker({ blocker_id: 'b2', request_id: 'r2', delivered_at: 3 }),
    ],
    [
      'an objective without its owner or version',
      `${feedback.prefix}_blockers`,
      blocker({ blocker_id: 'b2', request_id: 'r2', objective_id: 'o1' }),
    ],
    [
      'an author without a tenure',
      `${feedback.prefix}_blockers`,
      blocker({ blocker_id: 'b2', request_id: 'r2', author_position_id: 'p1' }),
    ],
    ['a send without the holder', `${feedback.prefix}_blocker_sends`, send({ asked_position_id: 'p1' })],
    ['a send to nobody that moves up', `${feedback.prefix}_blocker_sends`, send({ moves_up_at: 9 })],
    ['a send for no blocker', `${feedback.prefix}_blocker_sends`, send({ blocker_id: 'missing' })],
  ])('refuses %s', async (_name, table, row) => {
    const db = await database();
    await insert(db, `${feedback.prefix}_blockers`, blocker());
    await expect(insert(db, table, row)).rejects.toThrow(/constraint/i);
  });

  it('leaves saved questions alone and is idempotent', async () => {
    const owned = await namespace(dialect);
    await owned.migrate(feedback.migrations, models);
    const db = owned.connection;
    await insert(db, `${feedback.prefix}_records`, {
      id: 'q1',
      session_id: 's1',
      tool_call_id: 't1',
      questions_json: '[]',
      state: 'pending',
      revision: 1,
      created_at: 1,
      expires_at: 2,
    });
    const saved = await db.all(`SELECT * FROM ${feedback.prefix}_records`);
    expect((await owned.migrate(feedback.migrations, models)).applied).toHaveLength(0);
    expect(await db.all(`SELECT * FROM ${feedback.prefix}_records`)).toEqual(saved);
    expect((await owned.migrate(feedback.migrations, models)).applied).toHaveLength(0);
  });

  it('keeps existing blocker rows readable in storage after replaying the baseline', async () => {
    const owned = await namespace(dialect);
    await owned.migrate(feedback.migrations, models);
    const db = owned.connection;
    await insert(db, `${feedback.prefix}_blockers`, blocker());
    await insert(
      db,
      `${feedback.prefix}_blocker_sends`,
      send({ asked_position_id: 'p1', asked_tenure: 1, moves_up_at: 9 }),
    );
    const savedBlockers = await db.all(`SELECT blocker_id, revision, state FROM ${feedback.prefix}_blockers`);
    const savedSends = await db.all(
      `SELECT blocker_id, send_number, asked_position_id FROM ${feedback.prefix}_blocker_sends`,
    );
    expect((await owned.migrate(feedback.migrations, models)).applied).toHaveLength(0);
    expect(await db.all(`SELECT blocker_id, revision, state FROM ${feedback.prefix}_blockers`)).toEqual(savedBlockers);
    expect(
      await db.all(`SELECT blocker_id, send_number, asked_position_id FROM ${feedback.prefix}_blocker_sends`),
    ).toEqual(savedSends);
  });
});
