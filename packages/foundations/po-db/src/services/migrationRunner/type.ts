import type { DbDialect } from '@agimon-ai/po-contract/db';

export interface NamespaceReport {
  readonly prefix: string;
  readonly ownerPackage: string;
  readonly dialect: DbDialect;
  readonly installedVersion: number | null;
  readonly targetVersion: number | null;
  readonly pending: readonly number[];
  readonly backfill: readonly number[];
  readonly compatibility: 'compatible' | 'newer-readable' | 'incompatible' | 'unknown';
  readonly status: 'active' | 'failed' | 'orphaned';
  readonly committed: boolean;
  readonly failure?: string;
}
