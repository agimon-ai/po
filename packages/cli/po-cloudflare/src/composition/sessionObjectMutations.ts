import { SessionMutationError } from '../dataTypes/sessionObjectMutationErrors';
import type { DoFileStorage } from './doFileSystem';
import { StorageOutbox } from './storageOutbox';

const SESSION_LIMIT = 32 * 1024 * 1024;
function byteLength(value: Parameters<R2Bucket['put']>[1]) {
  if (value === null) return 0;
  if (typeof value === 'string') return new TextEncoder().encode(value).byteLength;
  if ('byteLength' in value) return value.byteLength;
  if ('size' in value) return value.size;
  return undefined;
}

function install({ sql }: DoFileStorage, prefix: string) {
  sql.exec(`CREATE TABLE IF NOT EXISTS session_artifact_quota (
    id INTEGER PRIMARY KEY CHECK(id=1), prefix TEXT NOT NULL, ready INTEGER NOT NULL, cursor TEXT,
    used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(used_bytes>=0),
    pending_reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK(pending_reserved_bytes>=0),
    generation INTEGER NOT NULL DEFAULT 0, checked_gen INTEGER NOT NULL DEFAULT 0) STRICT`);
  sql.exec(`CREATE TABLE IF NOT EXISTS session_move_credits (
    src TEXT PRIMARY KEY, dst TEXT UNIQUE NOT NULL, op_id TEXT NOT NULL, size INTEGER NOT NULL) STRICT`);
  sql.exec(`CREATE TABLE IF NOT EXISTS session_object_mutations (
    object_key TEXT PRIMARY KEY, mutation_gen INTEGER UNIQUE NOT NULL, state TEXT NOT NULL,
    physical_op_kind TEXT NOT NULL CHECK(physical_op_kind IN ('single_put_create','single_put_overwrite',
      'multipart_uploading','multipart_completing','delete','move_src_delete')),
    rpc_dispatched INTEGER NOT NULL DEFAULT 0, op_id TEXT NOT NULL, upload_id TEXT,
    prev_size INTEGER NOT NULL, prev_etag TEXT, prev_version TEXT, move_peer_key TEXT,
    reserved_bytes INTEGER NOT NULL, unresolved_since_ms INTEGER) STRICT`);
  sql.exec(
    'INSERT OR IGNORE INTO session_artifact_quota (id,prefix,ready) VALUES (1,?,?)',
    prefix,
    Number(prefix.startsWith('v2/')),
  );
  if (!sql.exec('SELECT id FROM session_artifact_quota WHERE prefix=?', prefix).toArray().length)
    throw new Error('Session artifact prefix changed');
}

type Mutation = {
  object_key: string;
  mutation_gen: number;
  state: string;
  physical_op_kind: string;
  rpc_dispatched: number;
  op_id: string;
  upload_id: string | null;
  prev_size: number;
  move_peer_key: string | null;
  reserved_bytes: number;
};

/** One exclusive writer per session activation. The alarm must retry while recover returns false. */
export class SessionObjectMutations {
  readonly outbox: StorageOutbox;
  private readonly active = new Set<string>();
  constructor(
    private readonly storage: DoFileStorage,
    private readonly bucket: R2Bucket,
    private readonly prefix: string,
    private readonly schedule: () => Promise<void>,
  ) {
    if (!prefix.endsWith('/')) throw new Error('Invalid session prefix');
    install(storage, prefix);
    this.outbox = new StorageOutbox(storage, prefix);
  }
  private quota() {
    return this.storage.sql
      .exec(
        'SELECT ready,cursor,used_bytes,pending_reserved_bytes,generation,checked_gen FROM session_artifact_quota WHERE id=1',
      )
      .toArray()[0];
  }
  ready() {
    return !!this.quota().ready;
  }
  artifactBytes() {
    return Number(this.quota().used_bytes);
  }
  async ensureReady() {
    if (!this.ready()) {
      await this.schedule();
      throw new SessionMutationError({ status: 503, message: 'Session artifact quota initializing' });
    }
  }
  private async initialize(cursor: string | null) {
    const page = await this.bucket.list({ prefix: this.prefix, limit: 64, ...(cursor ? { cursor } : {}) });
    this.storage.transactionSync(() => {
      const applied = this.storage.sql
        .exec(
          `UPDATE session_artifact_quota SET used_bytes=used_bytes+?,cursor=?,ready=? WHERE ready=0 AND cursor IS ? RETURNING id`,
          page.objects.reduce((total, object) => total + object.size, 0),
          page.truncated ? page.cursor : null,
          Number(!page.truncated),
          cursor,
        )
        .toArray();
      if (applied.length) for (const { key } of page.objects) this.outbox.enqueue({ kind: 'observe', key });
    });
    return this.ready();
  }
  private current(key: string) {
    return this.storage.sql.exec('SELECT * FROM session_object_mutations WHERE object_key=?', key).toArray()[0] as
      | Mutation
      | undefined;
  }
  blocked(key: string) {
    return this.active.has(key) || !!this.current(key);
  }
  hidden(key: string) {
    const row = this.current(key);
    return !!row?.rpc_dispatched && (row.physical_op_kind === 'delete' || row.physical_op_kind === 'move_src_delete');
  }

  private reserve(
    key: string,
    prev: R2Object | null,
    size: number,
    kind: string,
    opId: string,
    peer?: string,
    credit = false,
  ) {
    return this.storage.transactionSync(() => {
      const quota = this.quota();
      const reserved = Math.max(0, size - (prev?.size ?? 0));
      // Count both physical copies until deletion. Only a move with an independently pinned
      // source can borrow the space for its copy, never an ordinary write or a chained copy.
      let allowance = 0;
      if (credit && peer && reserved) {
        const sql = this.storage.sql;
        if (
          sql
            .exec('SELECT 1 FROM session_move_credits WHERE src IN (?,?) OR dst IN (?,?) LIMIT 1', peer, key, peer, key)
            .toArray().length
        )
          throw new SessionMutationError({ status: 503, message: 'Move credit already reserved' });
        sql.exec('INSERT INTO session_move_credits(src,dst,op_id,size) VALUES(?,?,?,?)', peer, key, opId, reserved);
        allowance = Number(sql.exec('SELECT sum(size) AS total FROM session_move_credits').toArray()[0].total);
      }
      if (
        reserved &&
        Number(quota.used_bytes) + Number(quota.pending_reserved_bytes) + reserved > SESSION_LIMIT + allowance
      )
        throw new SessionMutationError({ status: 413, message: 'Session artifact quota exceeded' });
      this.storage.sql.exec(
        'UPDATE session_artifact_quota SET generation=generation+1,pending_reserved_bytes=pending_reserved_bytes+?',
        reserved,
      );
      this.storage.sql.exec(
        `INSERT INTO session_object_mutations (object_key,mutation_gen,state,physical_op_kind,op_id,prev_size,prev_etag,prev_version,move_peer_key,reserved_bytes)
   VALUES (?,?,'reserved',?,?,?,?,?,?,?)`,
        key,
        Number(quota.generation) + 1,
        kind,
        opId,
        prev?.size ?? 0,
        prev?.etag ?? null,
        prev?.version ?? null,
        peer ?? null,
        reserved,
      );
      this.outbox.enqueue({ kind: 'reserve', key, opId, bytes: reserved });
      return this.current(key)!;
    });
  }
  private finish(row: Mutation, size = row.prev_size, quarantine?: string, published = false) {
    this.storage.transactionSync(() => {
      if (this.current(row.object_key)?.mutation_gen !== row.mutation_gen) throw new Error('Stale session mutation');
      if (!quarantine && !published)
        this.storage.sql.exec('DELETE FROM session_move_credits WHERE dst=? AND op_id=?', row.object_key, row.op_id);
      if (
        published ||
        (row.rpc_dispatched && (row.physical_op_kind === 'delete' || row.physical_op_kind === 'move_src_delete'))
      ) {
        this.storage.sql.exec(
          'DELETE FROM session_move_credits WHERE src=? OR (dst=? AND op_id<>?)',
          row.object_key,
          row.object_key,
          row.op_id,
        );
      }
      if (quarantine)
        this.storage.sql.exec(
          `UPDATE session_object_mutations SET state=?,unresolved_since_ms=COALESCE(unresolved_since_ms,?) WHERE object_key=?`,
          quarantine,
          Date.now(),
          row.object_key,
        );
      else {
        this.storage.sql.exec('DELETE FROM session_object_mutations WHERE object_key=?', row.object_key);
        this.outbox.enqueue({ kind: 'settle', key: row.object_key, opId: row.op_id });
      }
      this.storage.sql.exec(
        'UPDATE session_artifact_quota SET used_bytes=used_bytes+?,pending_reserved_bytes=pending_reserved_bytes-?',
        size - row.prev_size,
        quarantine ? 0 : row.reserved_bytes,
      );
    });
  }
  private async mutate<T>(key: string, peer: string | undefined, run: (prev: R2Object | null) => Promise<T>) {
    if (!key.startsWith(this.prefix)) throw new Error('Wrong session artifact prefix');
    await this.ensureReady();
    const keys = peer?.startsWith(this.prefix) ? [key, peer].sort() : [key];
    if (keys.some((k) => this.blocked(k)))
      throw new SessionMutationError({ status: 503, message: 'Session object pending recovery' });
    for (const k of keys) this.active.add(k);
    try {
      return await run(await this.bucket.head(key));
    } finally {
      for (const k of keys) this.active.delete(k);
    }
  }
  private async arm(row: Mutation) {
    try {
      await this.schedule();
    } catch (error) {
      this.finish(row);
      throw error;
    }
  }
  private dispatch(row: Mutation) {
    const kind = row.physical_op_kind === 'multipart_uploading' ? 'multipart_completing' : row.physical_op_kind;
    const dispatched = this.storage.sql
      .exec(
        `UPDATE session_object_mutations SET state='inflight',rpc_dispatched=1,physical_op_kind=? WHERE mutation_gen=? AND rpc_dispatched=0 RETURNING mutation_gen`,
        kind,
        row.mutation_gen,
      )
      .toArray();
    if (!dispatched.length) throw new Error('Stale session dispatch');
    row.rpc_dispatched = 1;
  }

  /** Stream callers must supply the exact length from their FixedLengthStream. */
  async put(
    key: string,
    value: Parameters<R2Bucket['put']>[1],
    size: number,
    options: R2PutOptions = {},
    peer?: string,
    peerVersion?: string,
  ): Promise<R2Object | null> {
    const length = byteLength(value);
    if (length !== undefined && length !== size) throw new Error('Session upload length mismatch');
    return this.write(
      key,
      size,
      options,
      peer,
      (metadata) => this.bucket.put(key, value, { ...options, customMetadata: metadata }),
      undefined,
      peerVersion,
    );
  }
  private write(
    key: string,
    size: number,
    options: R2MultipartOptions,
    peer: string | undefined,
    put?: (metadata: Record<string, string>) => Promise<R2Object | null>,
    parts?: (uploadPart: R2MultipartUpload['uploadPart']) => Promise<R2UploadedPart[]>,
    peerVersion?: string,
  ) {
    return this.mutate(key, peer, async (prev) => {
      if (!Number.isSafeInteger(size) || size < 0 || size > SESSION_LIMIT)
        throw new SessionMutationError({ status: 413, message: 'Invalid session upload size' });
      const opId = options.customMetadata?.opId ?? crypto.randomUUID();
      if (!opId || opId === prev?.customMetadata?.opId) throw new Error('Reused session operation id');
      const kind = parts ? 'multipart_uploading' : prev ? 'single_put_overwrite' : 'single_put_create';
      if (peerVersion) {
        if (!peer?.startsWith(this.prefix) || peer === key || prev) throw new Error('Invalid move credit');
        const source = await this.bucket.head(peer);
        if (source?.version !== peerVersion || source.size !== size) throw new Error('Move source changed');
      }
      const row = this.reserve(key, prev, size, kind, opId, peer, !!peerVersion);
      await this.arm(row);
      const customMetadata = { ...options.customMetadata, opId, mutationGen: crypto.randomUUID() };
      let result: R2Object | null;
      if (parts) {
        const upload = await this.bucket.createMultipartUpload(key, { ...options, customMetadata });
        this.storage.sql.exec(
          'UPDATE session_object_mutations SET upload_id=? WHERE mutation_gen=?',
          upload.uploadId,
          row.mutation_gen,
        );
        const lengths = new Map<number, number>();
        const uploaded = await parts(async (number, value, partOptions) => {
          const length = byteLength(value);
          if (length === undefined) throw new Error('Session multipart requires sized parts');
          const part = await upload.uploadPart(number, value, partOptions);
          lengths.set(part.partNumber, length);
          return part;
        });
        if (uploaded.reduce((sum, part) => sum + (lengths.get(part.partNumber) ?? NaN), 0) !== size)
          throw new Error('Session multipart length mismatch');
        this.dispatch(row);
        result = await upload.complete(uploaded);
      } else {
        this.dispatch(row);
        result = await put!(customMetadata);
      }
      this.finish(row, result?.size, undefined, !!result);
      return result;
    });
  }
  multipart(
    key: string,
    size: number,
    parts: (uploadPart: R2MultipartUpload['uploadPart']) => Promise<R2UploadedPart[]>,
    options: R2MultipartOptions = {},
    peer?: string,
  ) {
    return this.write(key, size, options, peer, undefined, parts);
  }
  delete(key: string, expectedVersion?: string, peer?: string) {
    return this.mutate(key, peer, async (prev) => {
      if (expectedVersion !== undefined && prev?.version !== expectedVersion) throw new Error('Session object changed');
      if (!prev) return;
      const row = this.reserve(key, prev, 0, peer ? 'move_src_delete' : 'delete', crypto.randomUUID(), peer);
      await this.arm(row);
      this.dispatch(row);
      await this.bucket.delete(key);
      this.finish(row, 0);
    });
  }

  private async settle(row: Mutation) {
    const { object_key: key, physical_op_kind: kind } = row;
    if (!row.rpc_dispatched) {
      if (kind === 'multipart_uploading' && row.upload_id)
        await this.bucket.resumeMultipartUpload(key, row.upload_id).abort();
      return this.finish(row);
    }
    // Absence is not proof a delayed DELETE cannot still arrive. Never recycle on age alone.
    if (kind === 'delete' || kind === 'move_src_delete') {
      if (row.state === 'inflight')
        this.finish(row, 0, kind === 'delete' ? 'unresolved_delete' : 'unresolved_move_src');
      return;
    }
    const state = row.move_peer_key
      ? 'unresolved_move_dst'
      : kind === 'multipart_completing'
        ? 'unresolved_multipart_complete'
        : kind === 'single_put_create'
          ? 'unresolved_create'
          : 'unresolved_overwrite';
    if (row.state !== state) this.finish(row, row.prev_size, state);
    const object = await this.bucket.head(key);
    if (object?.customMetadata?.opId === row.op_id) this.finish(row, object.size, undefined, true);
  }
  async recover(): Promise<boolean> {
    const quota = this.quota();
    if (!quota.ready) return this.initialize(quota.cursor as string | null);
    const rows = this.storage.sql
      .exec(
        'SELECT object_key,mutation_gen FROM session_object_mutations WHERE mutation_gen>? ORDER BY mutation_gen LIMIT 16',
        Number(quota.checked_gen),
      )
      .toArray();
    for (const candidate of rows) {
      this.storage.sql.exec('UPDATE session_artifact_quota SET checked_gen=?', Number(candidate.mutation_gen));
      const key = String(candidate.object_key);
      const row = this.current(key);
      if (!row || row.mutation_gen !== candidate.mutation_gen || this.active.has(key)) continue;
      this.active.add(key);
      try {
        await this.settle(row);
      } finally {
        this.active.delete(key);
      }
    }
    if (rows.length < 16) this.storage.sql.exec('UPDATE session_artifact_quota SET checked_gen=0');
    return !this.storage.sql.exec('SELECT 1 FROM session_object_mutations LIMIT 1').toArray().length;
  }
}
