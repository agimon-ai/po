import { DatabaseSync } from 'node:sqlite';

import { DoFileStore, type DoFileStorage } from '../../src/composition/doFileSystem';

export function fileFixture(seed?: (database: DatabaseSync) => void) {
  const database = new DatabaseSync(':memory:');
  const storage: DoFileStorage = {
    sql: {
      exec(query, ...bindings) {
        const statement = database.prepare(query);
        const parameters = bindings.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value));
        if (!statement.columns().length) {
          statement.run(...parameters);
          return { toArray: () => [] };
        }
        const rows = statement
          .all(...parameters)
          .map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([key, value]) => [
                key,
                value instanceof Uint8Array ? value.slice().buffer : value,
              ]),
            ),
          );
        return { toArray: () => rows };
      },
    },
    transactionSync(callback) {
      database.exec('BEGIN');
      try {
        const result = callback();
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
  seed?.(database);
  const files = new DoFileStore(storage, 'test');
  return { storage, files, database };
}
