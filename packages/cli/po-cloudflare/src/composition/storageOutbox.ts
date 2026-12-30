import type { DoFileStorage } from './doFileSystem';
import type { StorageChange } from './storageLedger';

/** Session-local FIFO. Only the ledger-flush alarm sends batches. */
export class StorageOutbox {
  constructor(
    private readonly storage: DoFileStorage,
    private readonly writerId: string,
  ) {
    const { sql } = storage;
    sql.exec('CREATE TABLE IF NOT EXISTS storage_outbox(ticket INTEGER PRIMARY KEY, payload TEXT NOT NULL) STRICT');
    sql.exec(
      'CREATE TABLE IF NOT EXISTS storage_delivery(id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL, batch_size INTEGER) STRICT',
    );
    sql.exec('INSERT OR IGNORE INTO storage_delivery(id,sequence) VALUES (1,1)');
  }

  /** Called inside the quota mutation transaction. */
  enqueue(change: StorageChange) {
    if (!change.key.startsWith(this.writerId)) throw new Error('Wrong session artifact prefix');
    this.storage.sql.exec('INSERT INTO storage_outbox(payload) VALUES (?)', JSON.stringify(change));
  }

  /** False means more work. A thrown RPC leaves the identical batch ready for retry. */
  async flush(
    apply: (writerId: string, sequence: number, changes: StorageChange[]) => Promise<unknown>,
  ): Promise<boolean> {
    const { sql } = this.storage;
    const [delivery] = sql.exec('SELECT sequence,batch_size FROM storage_delivery WHERE id=1').toArray();
    const sequence = Number(delivery.sequence);
    const rows = sql
      .exec('SELECT ticket,payload FROM storage_outbox ORDER BY ticket LIMIT ?', Number(delivery.batch_size ?? 200))
      .toArray();
    if (!rows.length) return true;
    // Freeze the FIFO prefix before yielding: a lost reply must not fold later writes into a replay.
    if (delivery.batch_size === null) sql.exec('UPDATE storage_delivery SET batch_size=? WHERE id=1', rows.length);
    await apply(
      this.writerId,
      sequence,
      rows.map((row) => JSON.parse(String(row.payload)) as StorageChange),
    );
    return this.storage.transactionSync(() => {
      // Another flush may have acknowledged this sequence while the RPC was outstanding.
      const advanced = sql
        .exec(
          'UPDATE storage_delivery SET sequence=sequence+1,batch_size=NULL WHERE id=1 AND sequence=? RETURNING sequence',
          sequence,
        )
        .toArray();
      if (advanced.length) sql.exec('DELETE FROM storage_outbox WHERE ticket<=?', Number(rows[rows.length - 1].ticket));
      return !sql.exec('SELECT 1 FROM storage_outbox LIMIT 1').toArray().length;
    });
  }
}
