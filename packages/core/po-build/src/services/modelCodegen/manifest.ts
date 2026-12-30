import type { PoServerMigrationsManifestV2 } from '@agimon-ai/po-contract/db';

import type { GeneratedModels } from '.';
import { dialectDist } from './routes';

/** What a split package declares about its database. The build writes it, and the repository check compares it. */
export function migrationsManifest({
  contribution,
  contracts,
  dialects,
}: GeneratedModels): PoServerMigrationsManifestV2 {
  return {
    version: 2,
    namespaces: [{ prefix: contribution.prefix, dialects }],
    models: contracts,
    dialects: Object.fromEntries(
      dialects.map((dialect) => [
        dialect,
        {
          models: dialectDist('models', dialect),
          migrations: dialectDist('migrations', dialect),
          checksums: contribution.migrations[dialect]!.map(({ checksum }) => checksum),
        },
      ]),
    ),
  };
}
