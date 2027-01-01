import type { DbModelOf } from '@agimon-ai/po-db/model';

import type { schema as postgres } from './schema.postgres';
import type { schema as sqlite } from './schema.sqlite';

export type Model = DbModelOf<'home-tabs', typeof sqlite, typeof postgres>;
