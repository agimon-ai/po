import { PO_FILE_LIMITS } from '@agimon-ai/po-contract/env';

import { R2PutConflict } from '../dataTypes/spaceUploadErrors';
import type { DoFileStorage } from './doFileSystem';
import { r2StreamMetadata, r2WriteMetadata, workspaceBlobKey } from './r2Keys';
import { putStream } from './spaceUpload';
import type { BlobRef } from './workspaceBlobRefs';

export interface SessionBlobAccess {
  bucket: R2Bucket;
  org: string;
  workspace: string;
  acquire(ref: BlobRef): Promise<void>;
  cancel(ref: BlobRef): Promise<void>;
  release(refs: BlobRef[]): Promise<void>;
  schedule(): Promise<void>;
}

export function installBlobSchema({ sql }: DoFileStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS po_fs_pending_blobs (
    blob_id TEXT PRIMARY KEY, acquisition_gen INTEGER NOT NULL, state TEXT NOT NULL
    CHECK(state IN ('uploading','acquiring','acquired','cancelling'))) STRICT`);
  sql.exec(`CREATE TABLE IF NOT EXISTS po_fs_session_blob_counts (
    blob_id TEXT PRIMARY KEY, acquisition_gen INTEGER NOT NULL, ref_count INTEGER NOT NULL CHECK(ref_count >= 0)) STRICT`);
  sql.exec(`CREATE TABLE IF NOT EXISTS po_fs_blob_releases (
    blob_id TEXT PRIMARY KEY, acquisition_gen INTEGER NOT NULL) STRICT`);
}

function reference(row: Record<string, unknown>): BlobRef {
  return { blobId: String(row.blob_id), acquisitionGen: Number(row.acquisition_gen) };
}

/** One instance per session activation. Never recover another in-flight upload in this activation. */
export class SessionBlobs {
  readonly active = new Set<string>();
  constructor(
    private readonly storage: DoFileStorage,
    readonly access: SessionBlobAccess,
  ) {}

  key(id: string) {
    return workspaceBlobKey(this.access.org, this.access.workspace, id);
  }

  async publish(input: Uint8Array | PinnedStream, commit: (ref: BlobRef, sha256: string) => void) {
    const { sql } = this.storage;
    const size = input instanceof Uint8Array ? input.byteLength : input.size;
    if (!Number.isSafeInteger(size) || size < 0 || size > PO_FILE_LIMITS.r2MaxBytes)
      throw new RangeError('Invalid blob size');
    // Own the bytes across the digest, alarm and upload awaits.
    const bytes = input instanceof Uint8Array ? new Uint8Array(input) : input;
    const blobId = crypto.randomUUID();
    const key = this.key(blobId);
    const customMetadata =
      bytes instanceof Uint8Array ? await r2WriteMetadata(key, bytes) : r2StreamMetadata(key, bytes.sha256);
    if (!customMetadata) throw new Error('Missing workspace blob metadata');
    const ref = this.storage.transactionSync(() => {
      const [row] = sql
        .exec(`UPDATE po_fs_meta SET next_acquisition_gen=next_acquisition_gen+1
        WHERE id=1 RETURNING next_acquisition_gen-1 AS gen`)
        .toArray();
      const acquisitionGen = Number(row.gen);
      sql.exec(
        "INSERT INTO po_fs_pending_blobs(blob_id,acquisition_gen,state) VALUES (?,?,'uploading')",
        blobId,
        acquisitionGen,
      );
      return { blobId, acquisitionGen };
    });
    this.active.add(blobId);
    try {
      await this.access.schedule();
      const options = { customMetadata, onlyIf: { etagDoesNotMatch: '*' } };
      const result =
        bytes instanceof Uint8Array
          ? await this.access.bucket.put(key, bytes, options)
          : await putStream(this.access.bucket, key, bytes.size, bytes.stream, {
              ...options,
              customMetadata: { ...customMetadata, opId: bytes.opId },
              sha256: bytes.sha256,
            }).catch((error: unknown) => {
              if (error instanceof R2PutConflict) return null;
              throw error;
            });
      if (!result) {
        sql.exec('DELETE FROM po_fs_pending_blobs WHERE blob_id=?', blobId);
        throw new Error('Workspace blob UUID collision');
      }
      sql.exec("UPDATE po_fs_pending_blobs SET state='acquiring' WHERE blob_id=?", blobId);
      await this.access.acquire(ref);
      sql.exec("UPDATE po_fs_pending_blobs SET state='acquired' WHERE blob_id=?", blobId);
      this.storage.transactionSync(() => {
        sql.exec(
          'INSERT INTO po_fs_session_blob_counts(blob_id,acquisition_gen,ref_count) VALUES (?,?,1)',
          blobId,
          ref.acquisitionGen,
        );
        commit(ref, customMetadata.sha256);
        sql.exec('DELETE FROM po_fs_pending_blobs WHERE blob_id=?', blobId);
      });
    } finally {
      this.active.delete(blobId);
    }
  }

  /** False means at least one more page or active write needs another alarm. */
  async flush(): Promise<boolean> {
    const { sql } = this.storage;
    const pending = sql.exec('SELECT blob_id,acquisition_gen,state FROM po_fs_pending_blobs LIMIT 32').toArray();
    for (const row of pending) {
      const ref = reference(row);
      if (this.active.has(ref.blobId)) continue;
      if (row.state === 'uploading') await this.access.bucket.delete(this.key(ref.blobId));
      else {
        sql.exec("UPDATE po_fs_pending_blobs SET state='cancelling' WHERE blob_id=?", ref.blobId);
        await this.access.cancel(ref);
      }
      sql.exec('DELETE FROM po_fs_pending_blobs WHERE blob_id=? AND acquisition_gen=?', ref.blobId, ref.acquisitionGen);
    }
    const refs = sql.exec('SELECT blob_id,acquisition_gen FROM po_fs_blob_releases LIMIT 100').toArray().map(reference);
    if (refs.length) {
      await this.access.release(refs);
      this.storage.transactionSync(() => {
        for (const ref of refs)
          sql.exec(
            'DELETE FROM po_fs_blob_releases WHERE blob_id=? AND acquisition_gen<=?',
            ref.blobId,
            ref.acquisitionGen,
          );
      });
    }
    return !sql.exec('SELECT 1 FROM po_fs_pending_blobs UNION ALL SELECT 1 FROM po_fs_blob_releases LIMIT 1').toArray()
      .length;
  }
}

interface PinnedStream {
  opId: string;
  stream: ReadableStream<Uint8Array>;
  size: number;
  sha256: string;
}
