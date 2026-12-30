import { DatabaseSync, type StatementSync } from 'node:sqlite';

// Install once before boot. Prototype hooks see connections on first use, not
// untouched constructor calls. Sample after GC, outside timed operations.
export function trackSQLite() {
  const prototype = DatabaseSync.prototype;
  const { exec, prepare, close } = prototype;
  const databases = new Set<WeakRef<DatabaseSync>>();
  const statements = new WeakMap<DatabaseSync, Set<WeakRef<StatementSync>>>();

  function observe(database: DatabaseSync) {
    let entries = statements.get(database);
    if (!entries) {
      entries = new Set();
      statements.set(database, entries);
      databases.add(new WeakRef(database));
    }
    return entries;
  }

  prototype.exec = function (sql) {
    observe(this);
    return exec.call(this, sql);
  };
  prototype.prepare = function (sql) {
    const entries = observe(this);
    const statement = prepare.call(this, sql);
    entries.add(new WeakRef(statement));
    return statement;
  };
  prototype.close = function () {
    close.call(this);
    statements.get(this)?.clear();
  };

  return {
    sample() {
      let openDatabases = 0;
      let preparedStatements = 0;
      let nativeCacheEstimateBytes = 0;
      for (const ref of databases) {
        const database = ref.deref();
        if (!database?.isOpen) {
          databases.delete(ref);
          if (database) statements.delete(database);
          continue;
        }
        openDatabases++;
        const entries = statements.get(database)!;
        for (const entry of entries) {
          if (entry.deref()) preparedStatements++;
          else entries.delete(entry);
        }
        // Bypass the hook so the probe never contributes to occupancy. Model
        // main DB page payload at the cache target, not resident memory. This
        // excludes statement bytes and must not be added to process RSS.
        const row = prepare
          .call(
            database,
            `
          SELECT page_count, page_size, cache_size
          FROM pragma_page_count, pragma_page_size, pragma_cache_size
        `,
          )
          .get()!;
        const size = Number(row.page_size);
        const cache = Number(row.cache_size);
        const pages = cache < 0 ? Math.floor((-cache * 1024) / size) : cache;
        nativeCacheEstimateBytes += Math.min(Number(row.page_count), pages) * size;
      }
      return { openDatabases, preparedStatements, nativeCacheEstimateBytes };
    },
    dispose() {
      Object.assign(prototype, { exec, prepare, close });
      databases.clear();
    },
  };
}
