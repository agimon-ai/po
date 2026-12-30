import { defineServiceContract, type PoServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { PO_DB_SERVICE, PO_DB_STATUS_SERVICE } from '../constants/db';
import type { PoDb, PoDbStatus } from '../services/poDb/type';
import type { ScopedPoDbNamespace } from '../services/usePoDb/scoped';

/** Bound once at the host level; every workspace and session resolves the same connection. */
export const PO_DB_CONTRACT = defineServiceContract<PoDb>()(PO_DB_SERVICE, {
  scope: 'host',
  description:
    'Shared po/db connection (SQLite or PostgreSQL). For plugin migration contributions turn on Help mode and load help-how-to-db-migrations.',
});

/**
 * Whether `po/db` opened. Always published at the host once the open settles, so consumers report
 * `po/db unavailable (<reason>)` instead of waiting forever.
 */
export const PO_DB_STATUS_CONTRACT = defineServiceContract<PoDbStatus>()(PO_DB_STATUS_SERVICE, {
  scope: 'host',
  description: 'Whether the shared Po database is ready, or why it is unavailable (no_home, open_failed).',
});

/** Rejects missing, failed and mismatched admissions. */
export const PO_DB_READINESS_CONTRACT = defineServiceContract<{
  ready(prefix: string, ownerPackage: string): Promise<void>;
}>()('po/db-readiness', {
  scope: 'host',
  description:
    'Confirms that the admitted package has applied its database namespace migrations before binding a store.',
});

/** The host publishes a factory. Server admission projects it to the calling package's namespace. */
export const PO_DB_SCOPED_PROVIDER = defineServiceContract<(ownerPackage: string) => Promise<ScopedPoDbNamespace>>()(
  'po/db-scoped',
  {
    scope: 'host',
    description: 'Typed Drizzle storage bound to the admitted package after migrations.',
  },
);
export const PO_DB_SCOPED_CONTRACT = PO_DB_SCOPED_PROVIDER as unknown as PoServiceContract<
  Promise<ScopedPoDbNamespace>
>;
