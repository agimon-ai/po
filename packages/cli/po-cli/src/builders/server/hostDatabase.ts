import type { DbModelDialect } from '@agimon-ai/po-contract/db';
import type { MigrationSource } from '@agimon-ai/po-db';

import { SESSION_REMOVAL_OWNER } from '../../services/sessionRemoval';

const REGISTRY_OWNER = '@agimon-ai/po-registry';

/** Session removal in one dialect. The other dialect's modules are never evaluated. */
export async function sessionRemovalSource(dialect: DbModelDialect): Promise<MigrationSource> {
  const [{ default: contributions }, { default: models }] =
    dialect === 'postgres'
      ? await Promise.all([
          import('../../../generated/migrations.postgres'),
          import('../../../generated/models.postgres'),
        ])
      : await Promise.all([import('../../../generated/migrations.sqlite'), import('../../../generated/models.sqlite')]);
  return { ownerPackage: SESSION_REMOVAL_OWNER, required: true, contributions, models };
}

/** Open-session leases, ports and processes. */
export async function registrySource(dialect: DbModelDialect): Promise<MigrationSource> {
  const [{ default: contributions }, { default: models }] =
    dialect === 'postgres'
      ? await Promise.all([
          import('@agimon-ai/po-registry/extensions/migrations.postgres'),
          import('@agimon-ai/po-registry/extensions/models.postgres'),
        ])
      : await Promise.all([
          import('@agimon-ai/po-registry/extensions/migrations.sqlite'),
          import('@agimon-ai/po-registry/extensions/models.sqlite'),
        ]);
  return { ownerPackage: REGISTRY_OWNER, required: true, contributions, models };
}

/** The stores the host itself keeps, admitted before any package's. */
export const hostDatabaseSources = (dialect: DbModelDialect): Promise<MigrationSource[]> =>
  Promise.all([registrySource(dialect), sessionRemovalSource(dialect)]);
