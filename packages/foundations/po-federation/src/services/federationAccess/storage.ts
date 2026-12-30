import { fromSqliteDatabase } from '@agimon-ai/po-contract/db';
import { scopedNamespace, type ScopedPoDbNamespace, type ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, or, sql, lt } from 'drizzle-orm';

import bundles from '../../../generated/migrations.sqlite';
import models from '../../../generated/models.sqlite';
import type { FederationModel } from './model';
import type { FederationDatabase } from './type';

export const { prefix: FEDERATION_DB_PREFIX, migrations: federationMigrations } = bundles[0];

// Separate, application-owned SQLite stores (including Durable Objects) retain their own table names.
export async function federationNamespace(source: FederationDatabase): Promise<ScopedPoDbNamespace> {
  if ('query' in source) return source;
  const prefix = 'po_federation';
  const statements = federationMigrations.sqlite[0].statements.map((statement) =>
    statement
      .replaceAll(FEDERATION_DB_PREFIX, prefix)
      .replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')
      .replace('CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS '),
  );
  await source.exec(statements.join('\n'));
  const connection = fromSqliteDatabase(source);
  const unsupported = async () => {
    throw new Error('Not a host database');
  };
  return scopedNamespace({
    prefix,
    ownerPackage: '@agimon-ai/po-federation',
    dialect: 'sqlite',
    connection,
    sharedState: () => {
      throw new Error('Not a host database');
    },
    inspect: unsupported,
    plan: unsupported,
    migrate: unsupported,
    onSessionRemoved: unsupported,
    models,
  });
}
type Tables = FederationModel['sqlite'];
type Admission = Omit<Tables['admissions']['$inferInsert'], 'receipt_json'>;
export async function admitNonce(
  tx: ScopedPoDbTransaction,
  scope: string,
  nonce: string,
  expires_at: number,
  now: number,
) {
  const {
    db,
    tables: { replay: table },
  } = tx.query<FederationModel>('federation');

  await db.delete(table).where(lt(table.expires_at, now));
  return (
    (
      await db
        .insert(table)
        .values({ scope, nonce, expires_at })
        .onConflictDoNothing()
        .returning({ nonce: table.nonce })
    ).length > 0
  );
}
export async function readShare(tx: ScopedPoDbTransaction, workspace: string, issuer: string, subject: string) {
  const {
    db,
    tables: { shares: table },
  } = tx.query<FederationModel>('federation');
  const where = and(eq(table.workspace, workspace), eq(table.issuer, issuer), eq(table.subject, subject));

  return (await db.select().from(table).where(where).limit(1))[0];
}
export async function saveShare(tx: ScopedPoDbTransaction, row: Tables['shares']['$inferInsert']) {
  const {
    db,
    tables: { shares: table },
  } = tx.query<FederationModel>('federation');

  await db
    .insert(table)
    .values(row)
    .onConflictDoUpdate({
      target: [table.workspace, table.issuer, table.subject],
      set: { permissions: row.permissions },
    });
}
export async function readConsent(
  tx: ScopedPoDbTransaction,
  workspace: string,
  issuer: string,
  subject: string,
  calling_host: string,
) {
  const {
    db,
    tables: { consent: table },
  } = tx.query<FederationModel>('federation');
  const where = and(
    eq(table.workspace, workspace),
    eq(table.issuer, issuer),
    eq(table.subject, subject),
    eq(table.calling_host, calling_host),
  );

  return (await db.select().from(table).where(where).limit(1))[0];
}
export async function saveConsent(tx: ScopedPoDbTransaction, row: Tables['consent']['$inferInsert']) {
  const {
    db,
    tables: { consent: table },
  } = tx.query<FederationModel>('federation');

  await db
    .insert(table)
    .values(row)
    .onConflictDoUpdate({
      target: [table.workspace, table.issuer, table.subject, table.calling_host],
      set: { operations: row.operations },
    });
}
export async function readFeed(tx: ScopedPoDbTransaction, issuer: string) {
  const {
    db,
    tables: { feed: table },
  } = tx.query<FederationModel>('federation');
  const where = and(eq(table.issuer, issuer));

  return (await db.select().from(table).where(where).limit(1))[0];
}
export async function saveFeedState(tx: ScopedPoDbTransaction, row: Tables['feed']['$inferInsert']) {
  const {
    db,
    tables: { feed: table },
  } = tx.query<FederationModel>('federation');

  await db
    .insert(table)
    .values(row)
    .onConflictDoUpdate({ target: [table.issuer], set: { state_json: row.state_json } });
}
export async function readWork(tx: ScopedPoDbTransaction, workId: string) {
  const {
    db,
    tables: { work: table },
  } = tx.query<FederationModel>('federation');

  return (await db.select().from(table).where(eq(table.work_id, workId)).limit(1))[0];
}
export async function underWork(tx: ScopedPoDbTransaction, workId: string) {
  const {
    db,
    tables: { work: table },
  } = tx.query<FederationModel>('federation');
  const where = or(
    eq(table.work_id, workId),
    sql`substr(${table.work_id},1,${Array.from(workId).length + 1})=${workId + '/'}`,
  );

  return db.select({ work_id: table.work_id }).from(table).where(where).orderBy(table.work_id);
}
export async function listWork(tx: ScopedPoDbTransaction) {
  const {
    db,
    tables: { work: table },
  } = tx.query<FederationModel>('federation');

  return db.select({ work_id: table.work_id, grant_json: table.grant_json }).from(table);
}
export async function deleteWork(tx: ScopedPoDbTransaction, workId: string, grant?: string) {
  const {
    db,
    tables: { work: table },
  } = tx.query<FederationModel>('federation');
  const where = and(eq(table.work_id, workId), grant === undefined ? undefined : eq(table.grant_json, grant));

  await db.delete(table).where(where);
}
export async function saveWork(tx: ScopedPoDbTransaction, work_id: string, grant_json: string) {
  const {
    db,
    tables: { work: table },
  } = tx.query<FederationModel>('federation');
  const set = { grant_json, paused: 0, delegated_token: null, token_expires_at: null };

  await db
    .insert(table)
    .values({ work_id, ...set })
    .onConflictDoUpdate({ target: table.work_id, set });
}
export async function updateWork(
  tx: ScopedPoDbTransaction,
  workId: string,
  grant: string,
  set: Pick<Tables['work']['$inferInsert'], 'paused' | 'delegated_token' | 'token_expires_at'>,
) {
  const {
    db,
    tables: { work: table },
  } = tx.query<FederationModel>('federation');
  const where = and(eq(table.work_id, workId), eq(table.grant_json, grant), eq(table.paused, 0));

  return (await db.update(table).set(set).where(where).returning({ id: table.work_id })).length;
}
export async function readAdmission(tx: ScopedPoDbTransaction, key: Admission) {
  const {
    db,
    tables: { admissions: table },
  } = tx.query<FederationModel>('federation');
  const where = and(
    eq(table.occurrence_id, key.occurrence_id),
    eq(table.destination, key.destination),
    eq(table.action_digest, key.action_digest),
  );

  return (await db.select().from(table).where(where).limit(1))[0];
}
export async function claimAdmission(tx: ScopedPoDbTransaction, key: Admission, receipt_json: string) {
  const {
    db,
    tables: { admissions: table },
  } = tx.query<FederationModel>('federation');

  return (
    await db
      .insert(table)
      .values({ ...key, receipt_json })
      .onConflictDoNothing()
      .returning({ id: table.occurrence_id })
  ).length;
}
export async function completeAdmission(
  tx: ScopedPoDbTransaction,
  key: Admission,
  pending: string,
  receipt_json: string,
) {
  const {
    db,
    tables: { admissions: table },
  } = tx.query<FederationModel>('federation');
  const where = and(
    eq(table.occurrence_id, key.occurrence_id),
    eq(table.destination, key.destination),
    eq(table.action_digest, key.action_digest),
    eq(table.receipt_json, pending),
  );

  return (await db.update(table).set({ receipt_json }).where(where).returning({ id: table.occurrence_id })).length;
}
