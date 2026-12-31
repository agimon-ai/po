import type { DoFileStorage } from './doFileSystem';
import { defaultEdgeLogger } from './edgeLogger';
import type { PurgePrefix } from './r2Keys';

type Bucket = PurgePrefix['bucket'];
export type PurgeResult = { status: 'pending' } | { status: 'complete'; receipt: string };
const pending = { status: 'pending' } as const;
const active = new WeakMap<DoFileStorage, Map<string, number>>();
const limit = 128;

/** One stable tenant per authority. Use guarded buckets for writers, raw bindings for step. */
export class StoragePurge {
  constructor(
    private readonly storage: DoFileStorage,
    private readonly tenant: string,
    private readonly blocked?: () => boolean,
  ) {
    if (!tenant) throw new Error('Missing purge tenant');
  }

  private init() {
    const { sql } = this.storage;
    sql.exec(`CREATE TABLE IF NOT EXISTS purge_progress(
      tenant TEXT PRIMARY KEY, purge_fence_gen TEXT NOT NULL, state TEXT NOT NULL,
      plan TEXT, position INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
      escalated INTEGER NOT NULL DEFAULT 0, receipt TEXT) STRICT`);
    sql.exec(`CREATE TABLE IF NOT EXISTS active_physical_ops(
      tenant TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, bucket TEXT NOT NULL,
      object_key TEXT, upload_id TEXT, PRIMARY KEY(tenant,id), UNIQUE(tenant,bucket,object_key,upload_id)) STRICT`);
    sql.exec('CREATE INDEX IF NOT EXISTS physical_by_kind ON active_physical_ops(tenant,kind)');
  }

  private progress() {
    return this.storage.sql.exec('SELECT * FROM purge_progress WHERE tenant=?', this.tenant).toArray()[0];
  }

  status(): PurgeResult | undefined {
    if (
      !this.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='purge_progress'").toArray()
        .length
    )
      return;
    const row = this.progress();
    if (!row) return;
    return row.state === 'tombstoned-complete' && typeof row.receipt === 'string' && row.receipt
      ? { status: 'complete', receipt: row.receipt }
      : pending;
  }

  fenced() {
    return !!this.status();
  }

  /** Arm the purge lane before beginning. Revoke access and drain children before stepping. */
  begin(): PurgeResult {
    this.init();
    this.storage.sql.exec(
      "INSERT INTO purge_progress(tenant,purge_fence_gen,state) VALUES (?,?,'tombstoned-purging') ON CONFLICT(tenant) DO NOTHING",
      this.tenant,
      crypto.randomUUID(),
    );
    return this.status()!;
  }

  private writable() {
    if (this.blocked?.() || this.fenced()) throw new Error('Storage purged');
  }

  private remove(id: string) {
    this.storage.sql.exec('DELETE FROM active_physical_ops WHERE tenant=? AND id=?', this.tenant, id);
  }

  // Only a positive acknowledgement retires an operation. A thrown RPC may still land.
  private async dispatch<T>(
    bucket: Bucket,
    kind: string,
    send: () => Promise<T>,
    created?: (result: T, id: string) => void,
    deleteScope?: string,
  ) {
    const id = crypto.randomUUID();
    this.storage.sql.exec(
      'INSERT INTO active_physical_ops(tenant,id,kind,bucket,object_key) VALUES (?,?,?,?,?)',
      this.tenant,
      id,
      kind,
      bucket,
      deleteScope ?? null,
    );
    return this.track(async () => {
      const result = await send();
      if (created) created(result, id);
      else this.remove(id);
      return result;
    });
  }

  private async track<T>(send: () => Promise<T>) {
    const counts = active.get(this.storage) ?? new Map<string, number>();
    active.set(this.storage, counts);
    counts.set(this.tenant, (counts.get(this.tenant) ?? 0) + 1);
    try {
      return await send();
    } finally {
      const remaining = counts.get(this.tenant)! - 1;
      if (remaining) counts.set(this.tenant, remaining);
      else counts.delete(this.tenant);
    }
  }

  hasUnresolvedDelete(scope: string) {
    this.init();
    // Untagged deletes from older writers cannot be attributed safely.
    return (
      this.storage.sql
        .exec(
          "SELECT 1 FROM active_physical_ops WHERE tenant=? AND kind='delete_inflight' AND (object_key=? OR object_key IS NULL) LIMIT 1",
          this.tenant,
          scope,
        )
        .toArray().length > 0
    );
  }

  guard(bucket: Bucket, raw: R2Bucket, deleteScope?: string): R2Bucket {
    const wrap = (upload: R2MultipartUpload): R2MultipartUpload => {
      const { key, uploadId } = upload;
      const forget = () =>
        this.storage.sql.exec(
          "DELETE FROM active_physical_ops WHERE tenant=? AND bucket=? AND object_key=? AND upload_id=? AND kind='multipart_uploading'",
          this.tenant,
          bucket,
          key,
          uploadId,
        );
      return {
        key,
        uploadId,
        uploadPart: async (...args) => {
          this.writable();
          return this.track(() => upload.uploadPart(...args));
        },
        abort: async () => {
          await this.track(() => upload.abort());
          this.init();
          forget();
        },
        complete: async (parts) => {
          this.writable();
          this.init();
          return this.dispatch(bucket, 'multipart_completing', () => {
            forget();
            return upload.complete(parts);
          });
        },
      };
    };
    return {
      head: (key) => raw.head(key),
      get: ((...args: Parameters<R2Bucket['get']>) => raw.get(...args)) as R2Bucket['get'],
      list: (options) => raw.list(options),
      put: (async (...args: Parameters<R2Bucket['put']>) => {
        this.writable();
        this.init();
        return this.dispatch(bucket, 'single_put_inflight', () => raw.put(...args));
      }) as R2Bucket['put'],
      delete: async (keys) => {
        this.writable();
        this.init();
        return this.dispatch(bucket, 'delete_inflight', () => raw.delete(keys), undefined, deleteScope);
      },
      createMultipartUpload: async (key, options) => {
        this.writable();
        this.init();
        return wrap(
          await this.dispatch(
            bucket,
            'multipart_creating',
            () => raw.createMultipartUpload(key, options),
            (upload, id) => {
              this.storage.sql.exec(
                "UPDATE active_physical_ops SET kind='multipart_uploading',object_key=?,upload_id=? WHERE tenant=? AND id=?",
                key,
                upload.uploadId,
                this.tenant,
                id,
              );
            },
          ),
        );
      },
      resumeMultipartUpload: (key, id) => wrap(raw.resumeMultipartUpload(key, id)),
    };
  }

  /** One abort or one first-page drain per delivery. Repeat from the beginning after settlement. */
  async step(
    prefixes: readonly PurgePrefix[],
    env: Partial<Record<Bucket, R2Bucket>>,
    schedule: (at: number) => Promise<unknown>,
    noMount?: 'v1-workspace' | 'v1-local-session',
    beforeComplete?: () => void,
  ): Promise<PurgeResult> {
    const status = this.status();
    if (!status) throw new Error('Purge not fenced');
    if (status.status === 'complete') return status;
    await schedule(Date.now() + 5000);
    const { sql } = this.storage;
    if (
      (!prefixes.length && noMount !== 'v1-workspace') ||
      prefixes.some(
        ({ prefix, bucket }) =>
          !['PO_ARTIFACTS', 'PO_REGISTRIES'].includes(bucket) || !prefix.endsWith('/') || prefix.startsWith('/'),
      )
    )
      throw new Error('Invalid purge prefixes');
    const plan = JSON.stringify(prefixes.map(({ bucket, prefix }) => [bucket, prefix]));
    sql.exec('UPDATE purge_progress SET plan=? WHERE tenant=? AND plan IS NULL', plan, this.tenant);
    const row = this.progress();
    if (row.plan !== plan) throw new Error('Purge scope changed');
    if (row.state !== 'tombstoned-purging') return this.status()!;
    const revision = Number(row.revision);
    const current = () => this.progress()?.revision === revision;
    if (active.get(this.storage)?.has(this.tenant)) return pending;
    const [upload] = sql
      .exec("SELECT * FROM active_physical_ops WHERE tenant=? AND kind='multipart_uploading' LIMIT 1", this.tenant)
      .toArray();
    if (upload) {
      const bucket = env[upload.bucket as Bucket];
      if (!bucket) throw new Error('Missing purge bucket');
      await bucket.resumeMultipartUpload(String(upload.object_key), String(upload.upload_id)).abort();
      this.remove(String(upload.id));
      return pending;
    }
    const [op] = sql.exec('SELECT id FROM active_physical_ops WHERE tenant=? LIMIT 1', this.tenant).toArray();
    // No approved R2 settlement bound. Even an empty sweep never releases quarantine.
    if (op && !row.escalated) {
      sql.exec('UPDATE purge_progress SET escalated=1 WHERE tenant=?', this.tenant);
      defaultEdgeLogger.error('Purge blocked: unresolved physical operation requires escalation', row.purge_fence_gen);
    }
    // Keep the original scope pinned even for retries of a local session. Never abandon a started R2 sweep.
    if (
      noMount === 'v1-local-session' &&
      !env.PO_ARTIFACTS &&
      !revision &&
      !op &&
      prefixes.every(({ bucket }) => bucket === 'PO_ARTIFACTS')
    )
      prefixes = [];
    if (prefixes.some(({ bucket }) => !env[bucket])) throw new Error('Missing purge bucket');
    const position = Number(row.position);
    if (prefixes.length) {
      const target = prefixes[position % prefixes.length];
      const bucket = env[target.bucket]!;
      const page = await bucket.list({ prefix: target.prefix, limit });
      if (!current()) return pending;
      const keys = page.objects.map(({ key }) => key);
      if (keys.length > limit || keys.some((key) => !key.startsWith(target.prefix)))
        throw new Error('Invalid purge page');
      if (keys.length) {
        await this.dispatch(target.bucket, 'delete_inflight', () => bucket.delete(keys));
        return pending;
      }
      if (page.truncated !== false) throw new Error('Incomplete purge listing');
    }
    const next = position + 1;
    if (op && !prefixes.length) return pending;
    if (!op && (!prefixes.length || next === 2 * prefixes.length)) {
      // No job-drain protocol yet. Never acknowledge a scope with outstanding references.
      if (
        sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='org_job_refs'").toArray().length &&
        sql.exec('SELECT 1 FROM org_job_refs LIMIT 1').toArray().length
      )
        return pending;
      return this.storage.transactionSync(() => {
        if (sql.exec('SELECT 1 FROM active_physical_ops WHERE tenant=? LIMIT 1', this.tenant).toArray().length)
          return pending;
        beforeComplete?.();
        const receipt = JSON.stringify([this.tenant, row.purge_fence_gen]);
        sql.exec(
          `UPDATE purge_progress SET state='tombstoned-complete',receipt=?,revision=revision+1
        WHERE tenant=? AND revision=? AND NOT EXISTS(SELECT 1 FROM active_physical_ops WHERE tenant=?)`,
          receipt,
          this.tenant,
          revision,
          this.tenant,
        );
        return this.status()!;
      });
    }
    sql.exec(
      'UPDATE purge_progress SET position=?,revision=revision+1 WHERE tenant=? AND revision=?',
      op ? next % prefixes.length : next,
      this.tenant,
      revision,
    );
    return pending;
  }
}
