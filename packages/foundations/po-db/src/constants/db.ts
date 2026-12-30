export const PO_DB_SERVICE = 'po/db';
export const PO_DB_STATUS_SERVICE = 'po/db-status';
/** The database file, as path segments under the Po home. */
export const PO_DB_FILE = ['db', 'po.sqlite'] as const;
/** Owner-only: the folder holds every package's rows, secrets included. */
export const PO_DB_DIRECTORY_MODE = 0o700;
/** A table prefix: lowercase words joined by single underscores, never sqlite's own namespace. */
export const PO_DB_PREFIX_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;
/** ASCII prefixes must leave room for the longest ledger suffix in PostgreSQL's 63-byte identifiers. */
export const PO_DB_PREFIX_MAX_LENGTH = 63 - '_migrations_log'.length;
/** Core Postgres schemas and po-db's own tables: no plugin prefix may equal or nest under them. */
export const PO_DB_RESERVED_PREFIXES = ['po_host', 'po_sessions', 'po_db'] as const;
/** Registry of every prefix, its owner, and its purge-log progress. */
export const PO_DB_NAMESPACES_TABLE = 'po_db_namespaces';
/** Append-only log of confirmed session purges. */
export const PO_DB_PURGED_SESSIONS_TABLE = 'po_db_purged_sessions';
/** Purge log rows older than this are pruned even when a namespace has not seen them. */
export const PO_DB_PURGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** The Postgres schema that holds po-db's shared tables on a shared database. */
export const PO_DB_HOST_SCHEMA = 'po_host';
