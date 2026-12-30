import { type ScopedPoDbNamespace, migrationRunner, type PoDb } from '@agimon-ai/po-db';
import { scopedNamespace, createTestPoDb } from '@agimon-ai/po-db/testing';
import { onTestFinished } from 'vitest';

import migrations, { models } from '../../generated/migrations';
const [migration] = migrations;
const APPROVAL_DB_OWNER = migration.ownerPackage;

export async function migrateApproval(db: PoDb) {
  const reports = await migrationRunner(db, [
    {
      ownerPackage: APPROVAL_DB_OWNER,
      required: true,
      contributions: [migration],
      models: models[db.dialect as 'sqlite'],
    },
  ]).apply();
  if (!reports[0]?.committed) throw new Error(reports[0]?.failure ?? 'Approval migration failed');
  return {
    ready: async (prefix: string, owner: string) => {
      if (prefix !== migration.prefix || owner !== APPROVAL_DB_OWNER) throw new Error('Unknown owner');
    },
  };
}

export async function database(file = ':memory:'): Promise<ReturnType<typeof approvalNamespace>> {
  const db = await createTestPoDb(file);
  onTestFinished(() => db.close());
  await migrateApproval(db);
  return approvalNamespace(db);
}

export function approvalNamespace(db: PoDb): ScopedPoDbNamespace & Pick<PoDb, 'connection'> {
  const ns = scopedNamespace(db.namespace(migration.prefix, { ownerPackage: migration.ownerPackage }));
  return { ...ns, connection: db.connection };
}
