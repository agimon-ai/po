import type { DbModelOf } from '@agimon-ai/po-db/model';

import type { schema as postgres } from './schema.postgres';
import type { schema as sqlite } from './schema.sqlite';

/** Types only: the host loads one dialect's tables. PostgreSQL must match SQLite, or this fails to compile. */
export type SessionRemovalModel = DbModelOf<'sessionRemoval', typeof sqlite, typeof postgres>;
