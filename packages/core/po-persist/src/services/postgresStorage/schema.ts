// Postgres session tables (Plane 1): every session in one schema of the host's shared database, each table keyed by
// `session_id` first so a session's rows and its scans stay one index range.

import type { DbMigration } from '@agimon-ai/po-contract/db';

import type { CommitTable } from '../sqliteStorage/commit';

/** The schema every Postgres session table lives in. */
export const POSTGRES_SESSIONS_SCHEMA = 'po_sessions';
/** The version table `applyDbMigrations` keeps for the session tables (its ledger is `<table>_log`). */
export const POSTGRES_SESSIONS_VERSION_TABLE = 'durable_schema';

/** The table each commit table maps to. */
export const POSTGRES_SESSION_TABLES: { readonly [T in CommitTable]: string } = {
  recordIds: 'record_ids',
  conversations: 'conversations',
  entries: 'entries',
  tasks: 'tasks',
  promptOpReceipts: 'prompt_op_receipts',
  submissions: 'submissions',
  documents: 'documents',
  documentRevisions: 'document_revisions',
};

/** Immutable, ordered history of the session tables. Append only. */
export const POSTGRES_SESSION_MIGRATIONS: readonly DbMigration[] = [
  {
    version: 1,
    name: 'initial session schema',
    statements: [
      `CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        next_id BIGINT NOT NULL,
        next_seq BIGINT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      )`,
      'CREATE INDEX sessions_by_updated ON sessions (updated_at DESC, session_id)',
      `CREATE TABLE leases (
        session_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        fenced_epoch BIGINT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL
      )`,
      `CREATE TABLE record_ids (
        session_id TEXT NOT NULL,
        id BIGINT NOT NULL,
        record_type TEXT NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document')),
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE TABLE conversations (
        session_id TEXT NOT NULL,
        id BIGINT NOT NULL,
        owner_conversation_id BIGINT,
        owner_task_id BIGINT,
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      'CREATE INDEX conversations_by_owner_conversation ON conversations (session_id, owner_conversation_id, id)',
      'CREATE INDEX conversations_by_owner_task ON conversations (session_id, owner_task_id, id)',
      `CREATE TABLE entries (
        session_id TEXT NOT NULL,
        id BIGINT NOT NULL,
        conversation_id BIGINT NOT NULL,
        head BIGINT,
        commit_seq BIGINT NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      'CREATE INDEX entries_by_conversation ON entries (session_id, conversation_id, id DESC)',
      'CREATE INDEX entry_heads_by_conversation ON entries (session_id, conversation_id, id DESC) WHERE head IS NOT NULL',
      `CREATE TABLE tasks (
        session_id TEXT NOT NULL,
        id BIGINT NOT NULL,
        conversation_id BIGINT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
        abort_requested SMALLINT NOT NULL CHECK (abort_requested IN (0, 1)),
        background SMALLINT NOT NULL CHECK (background IN (0, 1)),
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      'CREATE INDEX tasks_by_status ON tasks (session_id, status, id)',
      'CREATE INDEX tasks_by_conversation ON tasks (session_id, conversation_id, id)',
      'CREATE INDEX tasks_by_kind ON tasks (session_id, kind, id)',
      'CREATE INDEX tasks_by_abort_requested ON tasks (session_id, abort_requested, id)',
      'CREATE INDEX tasks_by_background ON tasks (session_id, background, id)',
      `CREATE TABLE submissions (
        session_id TEXT NOT NULL,
        id BIGINT NOT NULL,
        conversation_id BIGINT NOT NULL,
        request_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      'CREATE INDEX submissions_by_request ON submissions (session_id, conversation_id, request_id)',
      'CREATE INDEX submissions_by_conversation ON submissions (session_id, conversation_id, id)',
      'CREATE INDEX submissions_by_status ON submissions (session_id, status, id)',
      `CREATE TABLE documents (
        session_id TEXT NOT NULL,
        id BIGINT NOT NULL,
        kind TEXT NOT NULL,
        family SMALLINT NOT NULL CHECK (family IN (0, 1)),
        key_value TEXT NOT NULL,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
        owner_id BIGINT NOT NULL,
        created_at BIGINT NOT NULL,
        retired_at BIGINT,
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE INDEX documents_by_address
        ON documents (session_id, kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at)`,
      'CREATE INDEX documents_by_scope ON documents (session_id, scope_kind, owner_id, id)',
      'CREATE INDEX documents_by_scope_kind ON documents (session_id, scope_kind, owner_id, kind, id)',
      `CREATE TABLE document_revisions (
        session_id TEXT NOT NULL,
        document_id BIGINT NOT NULL,
        seq BIGINT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')),
        version INTEGER NOT NULL,
        content TEXT NOT NULL,
        PRIMARY KEY (session_id, document_id, seq)
      )`,
      'CREATE INDEX document_revisions_by_kind ON document_revisions (session_id, document_id, kind, seq DESC)',
    ],
  },
  {
    version: 2,
    name: 'session collaboration',
    statements: [
      `CREATE TABLE people_journal (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        sequence BIGINT NOT NULL CHECK (sequence >= 0),
        actor_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, event_id),
        UNIQUE (session_id, sequence)
      )`,
      `CREATE TABLE human_attachments (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        attachment_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        blob_key TEXT NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, attachment_id)
      )`,
      `CREATE INDEX attachments_by_event ON human_attachments (session_id, event_id)`,
      `CREATE TABLE human_attachment_staging (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        staged_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        blob_key TEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, staged_id)
      )`,
      `CREATE INDEX staging_by_expiry ON human_attachment_staging (session_id, expires_at)`,
      `CREATE TABLE assistant_participation (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK (state IN ('on', 'pending-off', 'off')),
        revision BIGINT NOT NULL CHECK (revision >= 0),
        record TEXT NOT NULL,
        PRIMARY KEY (session_id)
      )`,
      `CREATE TABLE access_epochs (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        access_epoch BIGINT NOT NULL CHECK (access_epoch >= 0),
        PRIMARY KEY (session_id, actor_id)
      )`,
    ],
  },
  {
    version: 3,
    name: 'prompt receipts',
    statements: [
      `CREATE TABLE prompt_op_receipts (
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          org_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          op_id TEXT NOT NULL,
          conversation_id BIGINT NOT NULL,
          request_digest TEXT NOT NULL,
          kind TEXT NOT NULL,
          submission_id BIGINT,
          held_id TEXT,
          state TEXT NOT NULL,
          outcome_json TEXT,
          created_at_ms BIGINT NOT NULL,
          updated_at_ms BIGINT NOT NULL,
          expires_at_ms BIGINT NOT NULL,
          PRIMARY KEY (session_id, org_id, actor_id, op_id))`,
      `CREATE INDEX prompt_receipts_expiry ON prompt_op_receipts (session_id, expires_at_ms, org_id, actor_id, op_id)`,
    ],
  },
];

export const CURRENT_POSTGRES_SESSION_SCHEMA_VERSION = POSTGRES_SESSION_MIGRATIONS.at(-1)?.version ?? 0;
