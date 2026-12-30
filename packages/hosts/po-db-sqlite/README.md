# @agimon-ai/po-db-sqlite

Runs `po/db` models on SQLite. A host injects it together with its database adapter. Plugins use `@agimon-ai/po-db` and never import this package from services.

## Inject it from a host

```ts
import { sqliteDbAdapter } from '@agimon-ai/po-db-sqlite';

const dbAdapter = sqliteDbAdapter(sqlite); // any `po/sqlite` opener
```

The runtime imports no driver and no Node module, so Node, Cloudflare Durable Objects and SQLite WASM hosts share it. Pass the host's capabilities as the second argument when they are narrower, as on Durable Objects.

## Declare a model

Only `schema.sqlite.ts` and `model/<name>.sqlite.server.ts` import the schema helpers:

```ts
import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { text } from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table }) => ({
  items: table('items', { id: text('id').primaryKey() }),
}));
```
