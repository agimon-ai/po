import type { DoFileStorage } from './doFileSystem';
import type { StorageLedger } from './storageLedger';

// Routes may be reconstructed per RPC. The DO's storage, not a route or bucket, owns the queues.
const queues = new WeakMap<DoFileStorage, Map<string, Promise<void>>>();

async function serialize<T>(storage: DoFileStorage, keys: string[], run: () => Promise<T>) {
  const tails = queues.get(storage) ?? new Map<string, Promise<void>>();
  queues.set(storage, tails);
  // Enqueue the whole sorted set before yielding, including when two moves overlap in reverse order.
  const previous = keys.map((key) => tails.get(key) ?? Promise.resolve());
  const { promise, resolve } = Promise.withResolvers<void>();
  for (const key of keys) tails.set(key, promise);
  try {
    await Promise.all(previous);
    return await run();
  } finally {
    for (const key of keys) if (tails.get(key) === promise) tails.delete(key);
    resolve();
  }
}

interface LockedStorage {
  put(
    key: string,
    body: Parameters<R2Bucket['put']>[1],
    options: R2PutOptions & { size: number },
  ): Promise<R2Object | null>;
  delete(key: string, expectedVersion?: string): Promise<boolean>;
}

/** All writers of the physical prefix must route through this DO. Ledger shares its transaction. */
export class StorageMutex implements LockedStorage {
  constructor(
    private readonly storage: DoFileStorage,
    private readonly bucket: Pick<R2Bucket, 'head' | 'delete'> & {
      put(...args: Parameters<R2Bucket['put']>): Promise<R2Object | null>;
    },
    private readonly ledger: Pick<StorageLedger, 'local' | 'scope'>,
    private readonly beforeDispatch?: () => Promise<void>,
  ) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS storage_mutations (
      object_key TEXT PRIMARY KEY, scope TEXT NOT NULL, op_id TEXT NOT NULL, mutation_gen TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('unresolved_put','unresolved_delete')),
      expected_version TEXT, rpc_dispatched INTEGER NOT NULL DEFAULT 0,
      checked INTEGER NOT NULL DEFAULT 0) STRICT`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS storage_mutations_checked ON storage_mutations(scope,checked)');
  }

  put(...args: Parameters<LockedStorage['put']>) {
    return this.withKeys([args[0]], (locked) => locked.put(...args));
  }

  delete(key: string, expectedVersion?: string) {
    return this.withKeys([key], (locked) => locked.delete(key, expectedVersion));
  }

  async withKeys<T>(keys: readonly string[], run: (locked: LockedStorage) => Promise<T>) {
    const held = new Set(keys);
    return serialize(this.storage, [...held].sort(), async () => {
      const probing = new Set<string>();
      const check = (key: string) => {
        if (!held.has(key)) throw new Error('Storage key not locked');
        if (probing.has(key)) throw new Error('Storage key busy');
        if (this.pending(key)) throw new Error('Unresolved R2 mutation');
      };
      try {
        for (const key of held) check(key);
        return await run({
          put: async (key, body, { size, ...options }) => {
            check(key);
            if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid storage reservation size');
            const opId = options.customMetadata?.opId ?? crypto.randomUUID();
            const mutationGen = await this.dispatch(held, key, size, opId, null);
            const result = await this.bucket.put(key, body, {
              ...options,
              customMetadata: { ...options.customMetadata, opId, mutationGen },
            });
            // A conditional miss is also a definitive acknowledgement.
            this.finish(key, mutationGen);
            return result;
          },
          delete: async (key, expectedVersion) => {
            check(key);
            probing.add(key);
            let current;
            try {
              current = await this.bucket.head(key);
            } finally {
              probing.delete(key);
            }
            if (!current || (expectedVersion !== undefined && current.version !== expectedVersion)) return false;
            if (!current.version) throw new Error('Missing R2 version');
            check(key);
            const mutationGen = await this.dispatch(held, key, 0, crypto.randomUUID(), current.version);
            await this.bucket.delete(key);
            this.finish(key, mutationGen);
            return true;
          },
        });
      } finally {
        held.clear();
      }
    });
  }

  private async dispatch(held: Set<string>, key: string, bytes: number, opId: string, version: string | null) {
    // Persist the wake before any reservation. A crash in between leaves only a harmless wake.
    await this.beforeDispatch?.();
    if (!held.has(key)) throw new Error('Storage key not locked');
    const generation = crypto.randomUUID();
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        'INSERT INTO storage_mutations(object_key,scope,op_id,mutation_gen,state,expected_version) VALUES (?,?,?,?,?,?)',
        key,
        this.ledger.scope,
        opId,
        generation,
        version === null ? 'unresolved_put' : 'unresolved_delete',
        version,
      );
      this.ledger.local([{ kind: 'reserve', key, opId: generation, bytes }]);
    });
    // From this durable boundary onward, even a thrown RPC may still land at R2.
    this.storage.sql.exec('UPDATE storage_mutations SET rpc_dispatched=1 WHERE object_key=?', key);
    return generation;
  }

  private pending(key: string) {
    return this.storage.sql
      .exec('SELECT scope,op_id,mutation_gen,state,rpc_dispatched FROM storage_mutations WHERE object_key=?', key)
      .toArray()[0];
  }

  blocked(key: string) {
    return !!this.pending(key);
  }

  hidden(key: string) {
    const row = this.pending(key);
    return row?.state === 'unresolved_delete' && row.rpc_dispatched === 1;
  }

  private finish(key: string, generation: string) {
    this.storage.transactionSync(() => {
      this.storage.sql.exec('DELETE FROM storage_mutations WHERE object_key=? AND mutation_gen=?', key, generation);
      this.ledger.local([{ kind: 'settle', key, opId: generation }]);
    });
  }

  recover(key: string) {
    return serialize(this.storage, [key], async () => {
      const row = this.pending(key);
      if (!row) return true;
      if (row.scope !== this.ledger.scope) throw new Error('Storage scope mismatch');
      if (row.rpc_dispatched) {
        // Neither absence nor elapsed time fences a delayed unconditional DELETE.
        if (row.state === 'unresolved_delete') return false;
        const metadata = (await this.bucket.head(key))?.customMetadata;
        if (metadata?.opId !== row.op_id || metadata?.mutationGen !== row.mutation_gen) return false;
      }
      this.finish(key, String(row.mutation_gen));
      return true;
    });
  }

  async recoverPending(limit = 50) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Invalid storage recovery limit');
    const sql = this.storage.sql;
    const rows = sql
      .exec('SELECT object_key FROM storage_mutations WHERE scope=? ORDER BY checked LIMIT ?', this.ledger.scope, limit)
      .toArray();
    for (const row of rows) {
      const key = String(row.object_key);
      // Keep quarantined keys from starving the rest of the bounded recovery scan.
      sql.exec(
        'UPDATE storage_mutations SET checked=(SELECT MAX(checked)+1 FROM storage_mutations WHERE scope=?) WHERE object_key=?',
        this.ledger.scope,
        key,
      );
      await this.recover(key);
    }
    return {
      processed: rows.length,
      more: !!sql.exec('SELECT 1 FROM storage_mutations WHERE scope=? LIMIT 1', this.ledger.scope).toArray().length,
    };
  }
}
