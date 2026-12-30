/** One mirrored compaction history document, relative to the session artifact folder. */
export interface CompactionHistoryFile {
  readonly path: string;
  readonly text: string;
}

/** Canonical active-branch evidence, independent of the artifact mirror. */
export interface CompactionNote {
  readonly kind: 'summary' | 'checkpoint';
  readonly epoch: number;
  readonly checkpoint?: number;
  readonly entryId: string;
  readonly source: 'compact' | 'autocompact';
  readonly pass?: number;
  readonly tokensBefore?: number;
  readonly timestamp?: string;
  readonly body: string;
}

export interface CompactionNoteListOptions {
  readonly query?: string;
  readonly kind?: CompactionNote['kind'];
  readonly cursor?: string;
  readonly limit?: number;
}

export interface CompactionNoteReadOptions {
  readonly entryId: string;
  readonly offset?: number;
  readonly limit?: number;
}
