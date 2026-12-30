// Backend-level snapshot import and export of one session store: raw rows plus the exact ID and seq counters. This is
// deliberately not part of po-agent's `Storage`: only a backend that owns its rows can promise an exact copy.

import type { Storage } from '@agimon-ai/po-agent';

/** The durable tables a snapshot carries, in the order an import writes them. */
export const STORAGE_SNAPSHOT_TABLES = [
  'recordIds',
  'conversations',
  'entries',
  'tasks',
  'promptOpReceipts',
  'submissions',
  'documents',
  'documentRevisions',
] as const;

export type StorageSnapshotTable = (typeof STORAGE_SNAPSHOT_TABLES)[number];

/** A stored cell as a snapshot carries it. */
export type StorageSnapshotCell = string | number | null;

/** Rows of one table, each cell in `columns` order. */
export type StorageSnapshotChunk = {
  readonly table: StorageSnapshotTable;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly StorageSnapshotCell[])[];
};

/** A full store: its counters and its rows, streamed table by table in chunks. */
export type StorageSnapshot = {
  /** Next unminted record ID. */
  readonly nextId: number;
  /** Seq the next commit gets. */
  readonly nextSeq: number;
  readonly chunks: AsyncIterable<StorageSnapshotChunk>;
};

/** A backend that can stream its rows. The source must not commit while the stream is read. */
export interface StorageExport {
  exportSnapshot(): Promise<StorageSnapshot>;
}

/** A backend that can load a full snapshot into an empty store in one transaction. */
export interface StorageImport {
  importSnapshot(snapshot: StorageSnapshot): Promise<void>;
}

export const isStorageExport = <S extends Storage>(storage: S): storage is S & StorageExport =>
  typeof (storage as Partial<StorageExport>).exportSnapshot === 'function';

export const isStorageImport = <S extends Storage>(storage: S): storage is S & StorageImport =>
  typeof (storage as Partial<StorageImport>).importSnapshot === 'function';
