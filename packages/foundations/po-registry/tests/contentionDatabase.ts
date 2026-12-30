import { readFileSync } from 'node:fs';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { DbConnection } from '@agimon-ai/po-contract/db';

export const postgresUrl = process.env.PO_TEST_POSTGRES_URL;

export async function withPostgres(run: (connection: DbConnection) => Promise<void>) {
  if (!postgresUrl) throw new Error('Provide a disposable PO_TEST_POSTGRES_URL');
  const { createPostgresDbAdapter } = await import('@agimon-ai/po-db-postgres');
  const schema = 'registry_' + crypto.randomUUID().replaceAll('-', '');
  const adapter = createPostgresDbAdapter({ connectionString: postgresUrl, schema, retry: { maxAttempts: 3 } });
  const connection = await adapter.open({ kind: 'remote' }, BACKGROUND_CONTEXT);
  try {
    await connection.exec(readFileSync(new URL('../drizzle/postgres/0001_baseline.sql', import.meta.url), 'utf8'));
    await run(connection);
  } finally {
    try {
      await connection.exec('DROP SCHEMA "' + schema + '" CASCADE');
    } finally {
      await connection.close();
    }
  }
}
