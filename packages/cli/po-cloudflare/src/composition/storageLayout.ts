import type { SqlStorage } from '@cloudflare/workers-types';

export type StorageLayout = 'v1' | 'v2';

/** Only trusted hosted composition selects v2. Never consult legacy state there. */
export function selectStorageLayout(sql: SqlStorage, layout: StorageLayout = 'v1'): StorageLayout {
  if (layout === 'v2') return 'v2';
  if (layout !== 'v1') throw new Error('Invalid storage layout');

  sql.exec('CREATE TABLE IF NOT EXISTS storage_layout (id INTEGER PRIMARY KEY CHECK (id = 1), layout TEXT NOT NULL)');
  sql.exec("INSERT INTO storage_layout (id, layout) VALUES (1, 'v1') ON CONFLICT(id) DO NOTHING");
  const rows = sql.exec('SELECT layout FROM storage_layout WHERE id = 1').toArray();
  if (rows.length !== 1 || rows[0]?.layout !== layout) throw new Error('Storage layout mismatch');
  return layout;
}

/** Preserve the verified spelling first, then the other historical v1 account root, if distinct. */
export function verifiedStorageIssuers(
  layout: StorageLayout,
  configured: string | undefined,
  claimed: string,
): string[] {
  if (!configured) throw new Error('Missing storage issuer');
  const url = new URL(configured);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password)
    throw new Error('Invalid storage issuer');
  const origin = url.origin;
  if (layout === 'v1' && configured !== origin) {
    if (claimed === configured) return [configured, origin];
    if (claimed === origin) return [origin, configured];
  } else if ((layout === 'v1' || layout === 'v2') && claimed === origin) return [origin];
  throw new Error('Storage issuer mismatch');
}
