import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';

import migrations, { models } from '../../generated/migrations';
import type { MetricsModel } from '../../src/services/metricsStore/model';

export interface MetricsConnection extends ScopedPoDbNamespace {
  close(): Promise<void>;
  usage(): Promise<object[]>;
  tools(): Promise<object[]>;
}
export async function openMetricsConnection(file: string): Promise<MetricsConnection> {
  const db = await createTestPoDb(await openNodeSqliteDatabase(file));
  const [metrics] = migrations;
  const scoped = await testNamespace(db, metrics, models);
  const sqlite = scoped.query<MetricsModel>('metrics');
  return {
    ...scoped,
    close: () => db.close(),
    usage: async () => sqlite.db.select().from(sqlite.tables.usage),
    tools: async () => sqlite.db.select().from(sqlite.tables.tools),
  };
}
