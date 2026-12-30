import type { DoFileStorage } from './doFileSystem';

export interface TransferPin {
  srcAuthority: string;
  srcStoreKind: 'r2' | 'do_fs' | 'computer_vfs';
  srcKey: string;
  /** R2 mutationGen, or the non-reusable file_rev / vfs_rev. */
  srcMutationGen: string | number;
  srcVersion: string | null;
  srcEtag: string | null;
  srcSize: number;
  srcSha256: string | null;
  dstAuthority: string;
  dstKey: string;
}

export interface TransferOp extends TransferPin {
  opId: string;
  createdMs: number;
  expiresMs: number;
}

export interface TransferIO {
  /** Reject stale pins before returning the snapshot stream. */
  openPinned(op: TransferOp): Promise<ReadableStream<Uint8Array>>;
  /** Create only, with customMetadata.opId. False means definitely not published. */
  publishExclusive(op: TransferOp, stream: ReadableStream<Uint8Array>): Promise<boolean>;
  probe(op: TransferOp): Promise<{ customMetadata?: Record<string, string> } | null>;
  /** Atomic compare-and-delete against generation AND (for R2) version. Missing/replaced is success. */
  deletePinned(op: TransferOp): Promise<void>;
  /** Positive proof that publication cannot still complete. Expiry alone is not proof. */
  proveSettled?(op: TransferOp): Promise<boolean>;
}

const columns =
  'op_id, src_authority, src_store_kind, src_key, src_mutation_gen, src_version, src_etag, src_size, src_sha256, dst_authority, dst_key, created_ms, expires_ms';

/** One journal per authority activation. Only unresolved operations occupy rows. */
export class TransferOps {
  private readonly active = new Set<string>();

  constructor(
    private readonly storage: DoFileStorage,
    private readonly io: TransferIO,
  ) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS transfer_ops (
      op_id TEXT PRIMARY KEY, src_authority TEXT NOT NULL,
      src_store_kind TEXT NOT NULL CHECK(src_store_kind IN ('r2','do_fs','computer_vfs')),
      src_key TEXT NOT NULL, src_mutation_gen ANY NOT NULL, src_version TEXT, src_etag TEXT,
      src_size INTEGER NOT NULL CHECK(src_size >= 0), src_sha256 TEXT,
      dst_authority TEXT NOT NULL, dst_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('copying','dst_committed')),
      created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL) STRICT`);
  }

  private clear(op: TransferOp, state: 'copying' | 'dst_committed') {
    this.storage.sql.exec('DELETE FROM transfer_ops WHERE op_id = ? AND state = ?', op.opId, state);
  }

  private async finish(op: TransferOp, committed: boolean) {
    if (!committed) {
      const claimed = this.storage.sql
        .exec(
          "UPDATE transfer_ops SET state = 'dst_committed' WHERE op_id = ? AND state = 'copying' RETURNING op_id",
          op.opId,
        )
        .toArray();
      if (!claimed.length) return;
    }
    await this.io.deletePinned(op);
    this.clear(op, 'dst_committed');
  }

  async move(pin: TransferPin): Promise<string> {
    const gen = pin.srcMutationGen;
    if (
      !(typeof gen === 'string' ? gen.trim() : Number.isSafeInteger(gen) && gen > 0) ||
      (pin.srcStoreKind === 'r2' && !pin.srcVersion?.trim())
    )
      throw new Error('Missing source transfer pin');
    const createdMs = Date.now();
    const op = { ...pin, opId: crypto.randomUUID(), createdMs, expiresMs: createdMs + 86_400_000 };
    const stream = await this.io.openPinned(op);
    this.active.add(op.opId);
    try {
      this.storage.sql.exec(
        `INSERT INTO transfer_ops (${columns}, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'copying')`,
        op.opId,
        op.srcAuthority,
        op.srcStoreKind,
        op.srcKey,
        gen,
        op.srcVersion,
        op.srcEtag,
        op.srcSize,
        op.srcSha256,
        op.dstAuthority,
        op.dstKey,
        createdMs,
        op.expiresMs,
      );
      if (!(await this.io.publishExclusive(op, stream))) {
        this.clear(op, 'copying');
        throw new Error('Transfer destination already exists');
      }
      await this.finish(op, false);
      return op.opId;
    } finally {
      this.active.delete(op.opId);
    }
  }

  private async resume(op: TransferOp, state: string) {
    if (state === 'dst_committed') return this.finish(op, true);
    let destination = await this.io.probe(op);
    if (!destination && (await this.io.proveSettled?.(op))) {
      // Publication could have finished between the first probe and the fence.
      destination = await this.io.probe(op);
      if (!destination) return this.clear(op, 'copying');
    }
    if (destination?.customMetadata?.opId === op.opId) await this.finish(op, false);
  }

  /** Bounded pages; an ambiguous put is never retried or discarded on a clock deadline. */
  async recover(): Promise<boolean> {
    const { sql } = this.storage;
    let cursor = '';
    for (;;) {
      const rows = sql
        .exec(`SELECT ${columns}, state FROM transfer_ops WHERE op_id > ? ORDER BY op_id LIMIT 32`, cursor)
        .toArray();
      if (!rows.length) break;
      for (const row of rows) {
        cursor = String(row.op_id);
        if (this.active.has(cursor)) continue;
        const op: TransferOp = {
          opId: cursor,
          srcAuthority: String(row.src_authority),
          srcStoreKind: row.src_store_kind as TransferPin['srcStoreKind'],
          srcKey: String(row.src_key),
          srcMutationGen: row.src_mutation_gen as string | number,
          srcVersion: row.src_version as string | null,
          srcEtag: row.src_etag as string | null,
          srcSize: Number(row.src_size),
          srcSha256: row.src_sha256 as string | null,
          dstAuthority: String(row.dst_authority),
          dstKey: String(row.dst_key),
          createdMs: Number(row.created_ms),
          expiresMs: Number(row.expires_ms),
        };
        this.active.add(cursor);
        try {
          await this.resume(op, String(row.state));
        } finally {
          this.active.delete(cursor);
        }
      }
    }
    return sql.exec('SELECT 1 FROM transfer_ops LIMIT 1').toArray().length > 0;
  }
}
