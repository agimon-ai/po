// PostgresStorage's commit statements: the same checks and net writes as SQLite (`../sqliteStorage/commit.ts`), each
// statement scoped to one `session_id`, IDs bound as one array parameter and rows as multi-row `VALUES`.

import type { DbExecutor, DbValue } from '@agimon-ai/po-contract/db';

import type {
  AddressRow,
  CommitStore,
  CommitTable,
  DocumentRow,
  RecordIdRow,
  VersionRow,
} from '../sqliteStorage/commit';
import { type Cell, RECEIPT_UPDATE } from '../sqliteStorage/rows';
import { POSTGRES_SESSION_TABLES } from './schema';

/** Parameters per insert statement, well under Postgres' 65535. */
const MAX_PARAMETERS = 30_000;

const CONFLICTS: Partial<Record<CommitTable, string>> = {
  recordIds: 'ON CONFLICT (session_id, id) DO NOTHING',
  tasks: `ON CONFLICT (session_id, id) DO UPDATE SET conversation_id = EXCLUDED.conversation_id, kind = EXCLUDED.kind,
    status = EXCLUDED.status, abort_requested = EXCLUDED.abort_requested, background = EXCLUDED.background,
    record = EXCLUDED.record`,
  promptOpReceipts: `ON CONFLICT (session_id, org_id, actor_id, op_id) DO UPDATE SET ${RECEIPT_UPDATE}`,
  submissions: `ON CONFLICT (session_id, id) DO UPDATE SET conversation_id = EXCLUDED.conversation_id,
    request_id = EXCLUDED.request_id, status = EXCLUDED.status, record = EXCLUDED.record`,
  // A created document is inserted, a stored one retired: one upsert writes both.
  documents: 'ON CONFLICT (session_id, id) DO UPDATE SET retired_at = EXCLUDED.retired_at, record = EXCLUDED.record',
};

/** A Postgres `BIGINT[]` literal of safe integers. */
export const bigintArray = (ids: readonly number[]): string => `{${ids.map((id) => String(Math.trunc(id))).join(',')}}`;

/** Inserts `rows` into one session's `table`, `session_id` first, in statements of at most `MAX_PARAMETERS`. */
export async function insertSessionRows(
  executor: DbExecutor,
  sessionId: string,
  table: CommitTable,
  columns: readonly string[],
  rows: readonly (readonly Cell[])[],
  conflict = CONFLICTS[table] ?? '',
): Promise<void> {
  if (rows.length === 0) return;
  const width = columns.length + 1;
  const size = Math.max(1, Math.floor(MAX_PARAMETERS / width));
  const tuple = `(${Array.from({ length: width }, () => '?').join(', ')})`;
  const head = `INSERT INTO ${POSTGRES_SESSION_TABLES[table]} (session_id, ${columns.join(', ')}) VALUES`;
  for (let start = 0; start < rows.length; start += size) {
    const chunk = rows.slice(start, start + size);
    const params: DbValue[] = [];
    for (const row of chunk) params.push(sessionId, ...row);
    await executor.run(`${head} ${chunk.map(() => tuple).join(', ')} ${conflict}`, ...params);
  }
}

/** One session's commit statements over a transaction handle. */
export function postgresCommitStore(executor: DbExecutor, sessionId: string): CommitStore {
  return {
    recordIds: async (ids) =>
      ids.length === 0
        ? []
        : executor.all<RecordIdRow>(
            'SELECT id, record_type FROM record_ids WHERE session_id = ? AND id = ANY(CAST(? AS BIGINT[]))',
            sessionId,
            bigintArray(ids),
          ),
    documents: async (ids) =>
      ids.length === 0
        ? []
        : executor.all<DocumentRow>(
            'SELECT record FROM documents WHERE session_id = ? AND id = ANY(CAST(? AS BIGINT[]))',
            sessionId,
            bigintArray(ids),
          ),
    // Driven by the requested IDs: each latest revision is one descending probe of the primary key.
    versions: async (ids) =>
      ids.length === 0
        ? []
        : executor.all<VersionRow>(
            `SELECT requested.id AS document_id, (
              SELECT version FROM document_revisions
              WHERE session_id = ? AND document_id = requested.id ORDER BY seq DESC LIMIT 1
            ) AS version FROM unnest(CAST(? AS BIGINT[])) AS requested(id)`,
            sessionId,
            bigintArray(ids),
          ),
    current: async (addresses) =>
      addresses.length === 0
        ? []
        : executor.all<AddressRow>(
            `SELECT document.id, document.kind, document.scope_kind, document.owner_id, document.family, document.key_value
              FROM jsonb_array_elements(CAST(? AS JSONB)) AS address(value) JOIN documents AS document
              ON document.session_id = ? AND document.kind = address.value->>0
              AND document.scope_kind = address.value->>1 AND document.owner_id = CAST(address.value->>2 AS BIGINT)
              AND document.family = CAST(address.value->>3 AS SMALLINT) AND document.key_value = address.value->>4
              WHERE document.retired_at IS NULL`,
            JSON.stringify(addresses),
            sessionId,
          ),
    insert: (table, columns, rows) => insertSessionRows(executor, sessionId, table, columns, rows),
    deleteRevisions: async (ids) => {
      if (ids.length === 0) return;
      await executor.run(
        'DELETE FROM document_revisions WHERE session_id = ? AND document_id = ANY(CAST(? AS BIGINT[]))',
        sessionId,
        bigintArray(ids),
      );
    },
  };
}
