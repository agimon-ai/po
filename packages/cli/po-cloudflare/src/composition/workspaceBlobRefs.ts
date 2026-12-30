import type { DoFileStorage } from './doFileSystem';

export interface BlobRef {
  blobId: string;
  acquisitionGen: number;
}

function validate(sessionId: string, gen: number) {
  if (!sessionId || typeof sessionId !== 'string' || !Number.isSafeInteger(gen) || gen < 1)
    throw new Error('Invalid blob reference');
}

/** One reference per session, regardless of how many local paths share it. */
export class WorkspaceBlobRefs {
  constructor(private readonly storage: DoFileStorage) {
    const { sql } = storage;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS workspace_blob_refs(blob_id TEXT PRIMARY KEY, ref_count INTEGER NOT NULL CHECK(ref_count>=0))',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS workspace_blob_session_refs(blob_id TEXT NOT NULL,session_id TEXT NOT NULL,acquisition_gen INTEGER NOT NULL,PRIMARY KEY(blob_id,session_id))',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS workspace_blob_cancelled(blob_id TEXT NOT NULL,session_id TEXT NOT NULL,acquisition_gen INTEGER NOT NULL,PRIMARY KEY(blob_id,session_id))',
    );
  }
  acquire(sessionId: string, { blobId, acquisitionGen }: BlobRef) {
    validate(sessionId, acquisitionGen);
    const { sql } = this.storage;
    this.storage.transactionSync(() => {
      if (
        sql
          .exec(
            'SELECT 1 FROM workspace_blob_cancelled WHERE blob_id=? AND session_id=? AND acquisition_gen>=?',
            blobId,
            sessionId,
            acquisitionGen,
          )
          .toArray().length
      )
        throw new Error('Blob acquisition cancelled');
      const current = sql
        .exec(
          'SELECT acquisition_gen FROM workspace_blob_session_refs WHERE blob_id=? AND session_id=?',
          blobId,
          sessionId,
        )
        .toArray()[0];
      if (current) {
        if (Number(current.acquisition_gen) > acquisitionGen) throw new Error('Stale blob acquisition');
        if (current.acquisition_gen !== acquisitionGen)
          sql.exec(
            'UPDATE workspace_blob_session_refs SET acquisition_gen=? WHERE blob_id=? AND session_id=?',
            acquisitionGen,
            blobId,
            sessionId,
          );
        return;
      }
      // UUIDs are never reused. Zero fences acquisitions during and after R2 deletion.
      if (
        !sql
          .exec(
            'INSERT INTO workspace_blob_refs(blob_id,ref_count) VALUES (?,1) ON CONFLICT(blob_id) DO UPDATE SET ref_count=ref_count+1 WHERE ref_count>0 RETURNING ref_count',
            blobId,
          )
          .toArray().length
      )
        throw new Error('Blob retired');
      sql.exec(
        'INSERT INTO workspace_blob_session_refs(blob_id,session_id,acquisition_gen) VALUES (?,?,?)',
        blobId,
        sessionId,
        acquisitionGen,
      );
    });
  }
  /** Retrying an ambiguous R2 delete returns the same retired IDs. */
  release(sessionId: string, refs: BlobRef[]): string[] {
    const { sql } = this.storage;
    return this.storage.transactionSync(() => {
      const retired = new Set<string>();
      for (const { blobId, acquisitionGen } of refs) {
        validate(sessionId, acquisitionGen);
        sql.exec(
          'INSERT INTO workspace_blob_cancelled(blob_id,session_id,acquisition_gen) VALUES (?,?,?) ON CONFLICT(blob_id,session_id) DO UPDATE SET acquisition_gen=max(acquisition_gen,excluded.acquisition_gen)',
          blobId,
          sessionId,
          acquisitionGen,
        );
        const removed = sql
          .exec(
            'DELETE FROM workspace_blob_session_refs WHERE blob_id=? AND session_id=? AND acquisition_gen<=? RETURNING blob_id',
            blobId,
            sessionId,
            acquisitionGen,
          )
          .toArray();
        // Cancellation can precede the first acquire, after the object was uploaded.
        const [row] = sql
          .exec(
            'INSERT INTO workspace_blob_refs(blob_id,ref_count) VALUES (?,0) ON CONFLICT(blob_id) DO UPDATE SET ref_count=ref_count-? RETURNING ref_count',
            blobId,
            removed.length,
          )
          .toArray();
        if (row.ref_count === 0) retired.add(blobId);
      }
      return [...retired];
    });
  }
  purge() {
    this.storage.sql.exec('DELETE FROM workspace_blob_session_refs');
    this.storage.sql.exec('DELETE FROM workspace_blob_refs');
    this.storage.sql.exec('DELETE FROM workspace_blob_cancelled');
  }
}
