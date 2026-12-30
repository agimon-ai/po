import type { PoServerMigrationsManifest } from '@agimon-ai/po-contract/db';

/** Each dialect's own contribution list. */
export type MigrationData = Readonly<Record<string, readonly unknown[]>>;

/** The service contract names a server plugin provides and injects, keyed by level, as the manifest lists them. */
export interface ServerContractNames {
  /** Private build data for the server graph, never copied to the package manifest. */
  readonly migrationData?: MigrationData;
  readonly migrations?: PoServerMigrationsManifest;
  readonly brain?: {
    readonly version: 1;
    readonly provides: Readonly<Record<string, readonly { name: string; description: string }[]>>;
  };
  readonly provides: Readonly<Record<string, readonly string[]>>;
  readonly injects: Readonly<Record<string, readonly string[]>>;
}
