import type { DbDialectModel, DbMigrationContribution } from '@agimon-ai/po-contract/db';

/** Supplied by package admission, never by the contribution module. */
export interface MigrationSource {
  readonly ownerPackage: string;
  readonly required: boolean;
  readonly contributions: readonly DbMigrationContribution[];
  /** This host's dialect of each model. Queries find them by name. */
  readonly models?: Readonly<Record<string, DbDialectModel>>;
}

export interface CatalogEntry extends DbMigrationContribution {
  readonly ownerPackage: string;
  readonly required: boolean;
}
