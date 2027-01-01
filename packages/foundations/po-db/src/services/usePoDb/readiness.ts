import { catalogMatches, migrationCatalog } from '../migrationCatalog';
import type { MigrationSource } from '../migrationCatalog/type';
import { migrationRunner } from '../migrationRunner';
import type { NamespaceReport } from '../migrationRunner/type';
import type { PoDb } from '../poDb/type';

/** Serialize overlapping workspace/session admissions on the host's connection. */
export function namespaceReadiness(db: PoDb, notice: (message: string) => void) {
  let pending = Promise.resolve();
  let matches: ReturnType<typeof catalogMatches> | undefined;
  let applied: string | undefined;
  let reports: readonly NamespaceReport[] = [];
  async function migrate(sources: readonly MigrationSource[]) {
    // A reload can replace a model's code without changing its history, so take the models every time.
    for (const source of sources) if (source.models) db.admitModels(source.ownerPackage, source.models);
    if (matches?.(sources)) return;
    matches = undefined;
    if (!sources.length) {
      reports = [];
      applied = undefined;
      return;
    }
    const entries = migrationCatalog(sources);
    const key = JSON.stringify(entries);
    const current = catalogMatches(sources, entries);
    if (key === applied) {
      matches = current;
      return;
    }
    applied = undefined;
    reports = await migrationRunner(db, sources).apply();
    for (const row of reports)
      if (row.status === 'failed') notice('po/db migration failed: ' + row.prefix + ' (' + row.failure + ')');
    const failed = reports.filter((row) => row.status === 'failed');
    const required = failed.find((row) => entries.some((entry) => entry.prefix === row.prefix && entry.required));
    if (required) throw new Error('Required migration failed: ' + required.prefix + ' (' + required.failure + ')');
    if (!failed.length) {
      applied = key;
      matches = current;
    }
  }
  return {
    apply: (sources: readonly MigrationSource[]) => {
      pending = pending.then(
        () => migrate(sources),
        () => migrate(sources),
      );
      return pending;
    },
    ready: async (prefix: string, ownerPackage: string) => {
      await pending;
      const report = reports.find((row) => row.prefix === prefix && row.status !== 'orphaned');
      if (!report) throw new Error('Namespace not admitted');
      if (report.ownerPackage !== ownerPackage || !report.committed)
        throw new Error(report.failure ?? 'Namespace not ready');
    },
  };
}
