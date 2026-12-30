import type { DoFileStorage } from './doFileSystem';

export type StorageChange =
  | { kind: 'reserve'; key: string; opId: string; bytes: number }
  | { kind: 'settle'; key: string; opId: string }
  | { kind: 'observe'; key: string };

/** Owner/network-local accounting. The caller binds scope and authorizes physical bucket keys. */
export class StorageLedger {
  constructor(
    private readonly storage: DoFileStorage,
    readonly scope: `org:${string}` | `account:${string}`,
  ) {
    const { sql } = storage;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS storage_usage(scope TEXT PRIMARY KEY, bytes INTEGER NOT NULL DEFAULT 0, reserved_bytes INTEGER NOT NULL DEFAULT 0, pending_op_count INTEGER NOT NULL DEFAULT 0)',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS storage_objects(scope TEXT NOT NULL,key TEXT NOT NULL,bytes INTEGER NOT NULL DEFAULT 0,pending_op_count INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,key))',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS storage_reservations(scope TEXT NOT NULL,op_id TEXT NOT NULL,key TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(scope,op_id))',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS storage_writer_watermarks(scope TEXT NOT NULL,writer TEXT NOT NULL,sequence INTEGER NOT NULL,PRIMARY KEY(scope,writer))',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS storage_reconcile(ticket INTEGER PRIMARY KEY AUTOINCREMENT,scope TEXT NOT NULL,key TEXT NOT NULL,UNIQUE(scope,key))',
    );
    sql.exec('CREATE INDEX IF NOT EXISTS storage_reconcile_queue ON storage_reconcile(scope,ticket)');
    sql.exec('INSERT OR IGNORE INTO storage_usage(scope) VALUES (?)', scope);
  }

  usage() {
    const [row] = this.storage.sql
      .exec('SELECT bytes,reserved_bytes,pending_op_count FROM storage_usage WHERE scope=?', this.scope)
      .toArray();
    return {
      bytes: Number(row.bytes),
      reservedBytes: Number(row.reserved_bytes),
      pendingOpCount: Number(row.pending_op_count),
    };
  }

  /** Stable writer IDs deliver contiguous immutable batches starting at 1. */
  apply(writerId: string, sequence: number, changes: readonly StorageChange[]) {
    if (!writerId || !Number.isSafeInteger(sequence) || sequence < 1 || changes.length > 200)
      throw new Error('Invalid storage batch');
    const { storage, scope } = this;
    const { sql } = storage;
    return storage.transactionSync(() => {
      const [row] = sql
        .exec('SELECT sequence FROM storage_writer_watermarks WHERE scope=? AND writer=?', scope, writerId)
        .toArray();
      const last = Number(row?.sequence ?? 0);
      if (sequence <= last) return false;
      if (sequence !== last + 1) throw new Error('Storage batch gap');
      this.local(changes);
      sql.exec(
        'INSERT OR REPLACE INTO storage_writer_watermarks(scope,writer,sequence) VALUES (?,?,?)',
        scope,
        writerId,
        sequence,
      );
      return true;
    });
  }

  /** Local mutex mutations only. Call inside the caller's transactionSync. */
  local(changes: readonly StorageChange[]): void {
    const {
      scope,
      storage: { sql },
    } = this;
    for (const change of changes) {
      if (!change.key) throw new Error('Missing storage key');
      if (change.kind !== 'observe') this.updateReservation(change);
      // Replacing assigns a fresh, non-reusable ticket, fencing any outstanding head.
      sql.exec('INSERT OR REPLACE INTO storage_reconcile(scope,key) VALUES (?,?)', scope, change.key);
    }
  }

  private updateReservation(change: Exclude<StorageChange, { kind: 'observe' }>) {
    const {
      scope,
      storage: { sql },
    } = this;
    const { key, opId } = change;
    if (!opId) throw new Error('Missing storage operation');
    const [existing] = sql
      .exec('SELECT key,bytes FROM storage_reservations WHERE scope=? AND op_id=?', scope, opId)
      .toArray();
    if (existing && existing.key !== key) throw new Error('Storage operation conflict');
    let delta: number;
    if (change.kind === 'reserve') {
      if (!Number.isSafeInteger(change.bytes) || change.bytes < 0) throw new Error('Invalid storage bytes');
      if (existing) {
        if (existing.bytes !== change.bytes) throw new Error('Storage reservation conflict');
        return;
      }
      sql.exec(
        'INSERT INTO storage_reservations(scope,op_id,key,bytes) VALUES (?,?,?,?)',
        scope,
        opId,
        key,
        change.bytes,
      );
      sql.exec('INSERT OR IGNORE INTO storage_objects(scope,key) VALUES (?,?)', scope, key);
      delta = change.bytes;
    } else if (change.kind === 'settle') {
      if (!existing) return;
      sql.exec('DELETE FROM storage_reservations WHERE scope=? AND op_id=?', scope, opId);
      delta = -Number(existing.bytes);
    } else throw new Error('Invalid storage change');
    const pending = change.kind === 'reserve' ? 1 : -1;
    sql.exec(
      'UPDATE storage_objects SET pending_op_count=pending_op_count+? WHERE scope=? AND key=?',
      pending,
      scope,
      key,
    );
    sql.exec(
      'UPDATE storage_usage SET reserved_bytes=reserved_bytes+?,pending_op_count=pending_op_count+? WHERE scope=?',
      delta,
      pending,
      scope,
    );
  }

  /** List discoveries and writer notifications are hints only. Never order different writers by timestamp. */
  async reconcile(bucket: { head(key: string): Promise<{ size: number } | null> }, limit = 50) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('Invalid reconciliation limit');
    const { storage, scope } = this;
    const { sql } = storage;
    const queue = sql
      .exec('SELECT ticket,key FROM storage_reconcile WHERE scope=? ORDER BY ticket LIMIT ?', scope, limit)
      .toArray();
    let processed = 0;
    for (const item of queue) {
      const key = String(item.key);
      const live = await bucket.head(key);
      if (live !== null && (!Number.isSafeInteger(live.size) || live.size < 0)) throw new Error('Invalid object size');
      storage.transactionSync(() => {
        if (
          !sql
            .exec('DELETE FROM storage_reconcile WHERE scope=? AND ticket=? RETURNING key', scope, Number(item.ticket))
            .toArray().length
        )
          return;
        const [old] = sql
          .exec('SELECT bytes,pending_op_count FROM storage_objects WHERE scope=? AND key=?', scope, key)
          .toArray();
        if (live === null) {
          // Every settlement requeues the key. Absence while pending is not evidence of deletion.
          if (!old || old.pending_op_count !== 0) return;
          sql.exec('DELETE FROM storage_objects WHERE scope=? AND key=?', scope, key);
        } else {
          sql.exec(
            'INSERT INTO storage_objects(scope,key,bytes) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET bytes=excluded.bytes',
            scope,
            key,
            live.size,
          );
        }
        sql.exec(
          'UPDATE storage_usage SET bytes=bytes+? WHERE scope=?',
          (live?.size ?? 0) - Number(old?.bytes ?? 0),
          scope,
        );
        processed++;
      });
    }
    return {
      processed,
      more: sql.exec('SELECT 1 FROM storage_reconcile WHERE scope=? LIMIT 1', scope).toArray().length > 0,
    };
  }
}
