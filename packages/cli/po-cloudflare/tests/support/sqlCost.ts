export interface SqlCost {
  statements: number;
  rowsRead: number;
  rowsWritten: number;
}

/** One operation per sample, one statement per exec. Keep native cursors intact for one/raw/iteration. */
export function sqlCost(storage: Pick<SqlStorage, 'exec'>) {
  const pending: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const sql: Pick<SqlStorage, 'exec'> = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) {
      const cursor = storage.exec<T>(query, ...bindings);
      pending.push(cursor);
      return cursor;
    },
  };
  return {
    sql,
    /** Call only after the operation has finished using its cursors. */
    finish(this: void): SqlCost {
      const cost = { statements: pending.length, rowsRead: 0, rowsWritten: 0 };
      for (const cursor of pending.splice(0)) {
        while (!cursor.next().done) {
          /* consume remaining rows before reading counters */
        }
        cost.rowsRead += cursor.rowsRead;
        cost.rowsWritten += cursor.rowsWritten;
      }
      return cost;
    },
  };
}
