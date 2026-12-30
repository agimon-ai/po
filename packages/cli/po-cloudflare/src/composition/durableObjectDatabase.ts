import { sqliteDbRuntime } from '@agimon-ai/po-db-sqlite';
import { DurableObjectSqliteDatabase } from '@agimon-ai/po-persist/sqliteCloudflare';

/** A Durable Object's SQLite storage with the SQLite query runtime. This Worker never names another dialect. */
export class DurableObjectDatabase extends DurableObjectSqliteDatabase {
  readonly dialectRuntime = sqliteDbRuntime;
}
