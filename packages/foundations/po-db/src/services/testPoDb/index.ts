import type { DbConnection } from '@agimon-ai/po-contract/db';
import type { SqliteDatabase } from '@agimon-ai/po-contract/sqlite';

import { createPoDb } from '../../services/poDb';
import type { PoDbHandle } from '../../services/poDb/type';

const isConnection = (value: DbConnection | SqliteDatabase): value is DbConnection =>
  'capabilities' in value && 'dialect' in value;

/**
 * A po-db for tests: over an already-open connection (any dialect) or SQLite facade, or on its own Node connection, in
 * memory by default or at `file`, which lets several processes share one database the way two Po processes share
 * `po.sqlite`. Opening a file needs the optional peer `@agimon-ai/po-host-node`.
 */
export async function createTestPoDb(target: string | DbConnection | SqliteDatabase = ':memory:'): Promise<PoDbHandle> {
  if (typeof target !== 'string')
    return isConnection(target) ? createPoDb({ connection: target }) : createPoDb({ database: target });
  const { openNodeSqliteDatabase } = await import('@agimon-ai/po-host-node');
  return createPoDb({ database: await openNodeSqliteDatabase(target) });
}
