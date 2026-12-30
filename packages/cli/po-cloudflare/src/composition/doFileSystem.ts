import {
  err,
  FileError,
  LineScanner,
  ok,
  StreamDecoder,
  type BinaryReader,
  type DirReader,
  type FileChange,
  type FileInfo,
  type FileSystem,
  type FileWatcher,
  type LineScan,
  type Result,
  type TextLine,
  type TextLineReader,
  type WatchTarget,
} from '@agimon-ai/po-agent/env';
import type { Context } from '@agimon-ai/po-contract/context';
import { PO_FILE_LIMITS } from '@agimon-ai/po-contract/env';

import { DestinationTaken, TxAbort } from '../dataTypes/doFileSystemErrors';
import { doFileTransfer } from './doFileTransfer';
import { durableObjectPath } from './durableObjectPath';
import { installBlobSchema, type SessionBlobs } from './sessionBlobs';
// pi-durable `FileSystem` over one Durable Object's SQLite storage, plus a read-only `/bundle` overlay.
import type { SpaceStreamWriter, SpaceUploadOptions } from './spaceUpload';
import type { TransferEndpoint } from './transferAdapter';

/** The parts of a SQLite-backed Durable Object's `ctx.storage` the file system uses. */
export interface DoFileStorage {
  readonly sql: {
    exec(
      query: string,
      ...bindings: (ArrayBuffer | string | number | null)[]
    ): { readonly rowsWritten?: number; toArray(): Record<string, unknown>[] };
  };
  transactionSync<T>(closure: () => T): T;
}

export const DO_WORKSPACE = '/workspace';
export const DO_HOME = '/home/po';
export const DO_TEMP = '/tmp';
export const DO_BUNDLE = '/bundle';
// ponytail: one row holds a whole file, so files stop at 1 MiB. Upgrade to chunked rows or R2 for larger files.
export const DO_MAX_FILE_BYTES = 1024 * 1024;

const ROOT = '/';
const SCHEMA = `CREATE TABLE IF NOT EXISTS po_fs_entries (
  path TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
  content BLOB,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  parent TEXT,
  file_rev INTEGER,
  transfer_op_id TEXT,
  storage_mode TEXT NOT NULL DEFAULT 'inline' CHECK(storage_mode IN ('inline','r2')),
  blob_id TEXT,
  sha256 TEXT
) STRICT`;

type Result_<T> = Promise<Result<T, FileError>>;
/** One entry. `content` may be absent for a file whose bytes the store reads on demand through `load`. */
export interface FileRow {
  blobId?: string;
  fileRev?: number;
  vfsRev?: number;
  r2Version?: string;
  r2Etag?: string;
  path: string;
  kind: 'file' | 'directory';
  content?: Uint8Array;
  size: number;
  mtimeMs: number;
}
type Row = FileRow;
interface Watch {
  readonly targets: readonly WatchTarget[];
  readonly onChange: (change: FileChange) => void;
  closed: boolean;
}

const encoder = new TextEncoder();

function aborted(context: Context, at?: string): Result<never, FileError> | undefined {
  return context.abortSignal?.aborted
    ? err(new FileError({ code: 'aborted', message: 'aborted', path: at }))
    : undefined;
}

function fail<T>(code: FileError['code'], message: string, at?: string): Result<T, FileError> {
  return err(new FileError({ code, message, path: at }));
}

function bytesOf(content: string | Uint8Array): Uint8Array {
  return typeof content === 'string' ? encoder.encode(content) : content;
}

function blob(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function parentOf(target: string): string {
  return durableObjectPath.dirname(target);
}

function isBelow(target: string, ancestor: string): boolean {
  return ancestor === ROOT ? target !== ROOT : target.startsWith(`${ancestor}/`);
}

function infoOf(row: Row): FileInfo {
  return {
    name: durableObjectPath.basename(row.path),
    path: row.path,
    kind: row.kind,
    size: row.size,
    mtimeMs: row.mtimeMs,
  };
}

type ExclusiveResult =
  | { readonly ok: true; readonly created: boolean; readonly paths: readonly string[] }
  | {
      readonly ok: false;
      readonly code: 'not_found' | 'not_directory' | 'invalid';
      readonly message: string;
      readonly at: string;
    };

/**
 * Where `DoFileSystem` keeps entries, by absolute path. `DoFileSystem` owns path rules, errors and rename checks; a store
 * only reads and writes entries, so a second backing store (Computer's, under `/workspace`) reuses those semantics.
 */
export interface FileStore {
  readonly id: string;
  inBundle(target: string): boolean;
  /** True when `target` is owned directly by the Durable Object SQLite store (never Computer or R2). */
  isDurableObjectOwned(target: string): boolean;
  /** The largest file `DoFileSystem` writes or reads whole at this path. */
  maxFileBytes(target: string): number;
  get(target: string): Row | undefined | Promise<Row | undefined>;
  children(directory: string): Row[] | Promise<Row[]>;
  writeSpaceStream?: SpaceStreamWriter;
  openRange?(row: FileRow, offset: number, length: number): Promise<Uint8Array>;
  load(row: Row): Uint8Array | Promise<Uint8Array>;
  put(target: string, kind: Row['kind'], content: Uint8Array | null, onlyNew?: boolean): void | Promise<void>;
  delete(target: string): void | Promise<void>;
  /** `onlyNew` forbids replacing an existing destination at commit time. */
  move(source: string, destination: string, onlyNew?: boolean): void | Promise<void>;
  /** Single-transaction exclusive file creation strictly beneath an existing directory `root`. */
  createFileExclusiveUnderRoot?(
    root: string,
    segments: readonly string[],
    bytes: Uint8Array,
  ): ExclusiveResult | Promise<ExclusiveResult>;
  watch(targets: readonly WatchTarget[], onChange: (change: FileChange) => void): FileWatcher;
  changed(...paths: string[]): void;
}

const subtree = 'path = ? OR (path >= ? AND path < ?)';

function installFileSchema(storage: DoFileStorage, hybrid = false) {
  const { sql } = storage;
  const schema = sql.exec(SCHEMA);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS po_fs_unpublish AFTER UPDATE OF file_rev ON po_fs_entries
    WHEN OLD.transfer_op_id IS NOT NULL AND NEW.file_rev IS NOT OLD.file_rev BEGIN
      UPDATE po_fs_entries SET transfer_op_id=NULL WHERE path=NEW.path;
    END`);
  sql.exec('CREATE INDEX IF NOT EXISTS po_fs_entries_parent ON po_fs_entries(parent,path)');
  sql.exec(`CREATE TABLE IF NOT EXISTS po_fs_meta (
    id INTEGER PRIMARY KEY CHECK(id=1),
    next_file_rev INTEGER NOT NULL, next_acquisition_gen INTEGER NOT NULL,
    inline_bytes_total INTEGER NOT NULL CHECK(inline_bytes_total >= 0)
  ) STRICT`);
  sql.exec(`INSERT OR IGNORE INTO po_fs_meta
    (id,next_file_rev,next_acquisition_gen,inline_bytes_total)
    VALUES (1,1,1,0)`);
  installBlobSchema(storage);
  const installed = hybridInstalled(sql);
  if (hybrid && !installed) {
    sql.exec('DROP TRIGGER IF EXISTS po_fs_overwrite');
  }
  for (const event of ['DELETE', 'UPDATE OF blob_id']) {
    const deleting = event === 'DELETE';
    sql.exec(`CREATE TRIGGER IF NOT EXISTS po_fs_release_${deleting ? 'delete' : 'update'} AFTER ${event} ON po_fs_entries
      WHEN OLD.blob_id IS NOT NULL ${deleting ? '' : 'AND OLD.blob_id IS NOT NEW.blob_id'} BEGIN
      UPDATE po_fs_session_blob_counts SET ref_count=ref_count-1 WHERE blob_id=OLD.blob_id;
      SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'Missing blob reference') END;
      INSERT INTO po_fs_blob_releases(blob_id,acquisition_gen)
        SELECT blob_id,acquisition_gen FROM po_fs_session_blob_counts WHERE blob_id=OLD.blob_id AND ref_count=0;
      DELETE FROM po_fs_session_blob_counts WHERE blob_id=OLD.blob_id AND ref_count=0;
    END`);
  }
  // Roll back stale proposals so the caller can retry with the allocator.
  const bounded = hybrid || installed;
  sql.exec(`CREATE TRIGGER IF NOT EXISTS ${bounded ? 'po_fs_hybrid_overwrite' : 'po_fs_overwrite'} AFTER UPDATE OF content ON po_fs_entries BEGIN
    UPDATE po_fs_meta SET next_file_rev = NEW.file_rev + 1,
      inline_bytes_total = inline_bytes_total - CASE WHEN OLD.storage_mode='inline' THEN OLD.size ELSE 0 END + CASE WHEN NEW.storage_mode='inline' THEN NEW.size ELSE 0 END
      WHERE id = 1 AND next_file_rev <= NEW.file_rev
      ${
        bounded
          ? `AND (NEW.storage_mode='r2' OR (NEW.size <= ${PO_FILE_LIMITS.inlineCacheLimit} AND
        inline_bytes_total - CASE WHEN OLD.storage_mode='inline' THEN OLD.size ELSE 0 END + NEW.size <= ${PO_FILE_LIMITS.sessionInlineBudget}))`
          : ''
      };
    SELECT CASE WHEN changes() = 0 THEN RAISE(ABORT, 'Stale file revision') END;
  END`);
  // Member retirement also deletes directly through SQL.
  sql.exec(`CREATE TRIGGER IF NOT EXISTS po_fs_delete_bytes AFTER DELETE ON po_fs_entries
    WHEN OLD.storage_mode='inline' AND OLD.size > 0 BEGIN
      UPDATE po_fs_meta SET inline_bytes_total = inline_bytes_total - OLD.size WHERE id = 1;
    END`);
  return 'rowsWritten' in schema;
}

function hybridInstalled(sql: DoFileStorage['sql']) {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE name='po_fs_hybrid_overwrite'").toArray().length > 0;
}

export function needsSpill(size: number, occupied: number) {
  return size > PO_FILE_LIMITS.inlineCacheLimit || occupied + size > PO_FILE_LIMITS.sessionInlineBudget;
}

/** Caller holds the transaction and has checked exclusivity. */
export function writeFileEntry(
  { sql }: DoFileStorage,
  target: string,
  kind: Row['kind'],
  content: Uint8Array | null,
  remote?: { blobId: string; sha256: string; size: number },
) {
  const size = content?.byteLength ?? 0;
  // Only inserts need explicit accounting. The overwrite trigger handles conflicts.
  const [allocation] = sql
    .exec(
      `UPDATE po_fs_meta SET next_file_rev = next_file_rev + 1,
    inline_bytes_total = inline_bytes_total + ?
    WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM po_fs_entries WHERE path = ?) RETURNING next_file_rev - 1 AS rev`,
      size,
      target,
    )
    .toArray();
  sql.exec(
    `INSERT INTO po_fs_entries (path,kind,content,size,mtime_ms,parent,storage_mode,blob_id,sha256,file_rev)
    VALUES (?,?,?,?,?,?,?,?,?,COALESCE(?, (SELECT next_file_rev FROM po_fs_meta WHERE id = 1)))
    ON CONFLICT (path) DO UPDATE SET kind = excluded.kind, content = excluded.content, size = excluded.size,
    mtime_ms = excluded.mtime_ms, parent = excluded.parent, storage_mode=excluded.storage_mode,blob_id=excluded.blob_id,sha256=excluded.sha256,file_rev = excluded.file_rev`,
    target,
    kind,
    content === null ? null : blob(content),
    remote?.size ?? size,
    Date.now(),
    parentOf(target),
    remote ? 'r2' : 'inline',
    remote?.blobId ?? null,
    remote?.sha256 ?? null,
    allocation ? Number(allocation.rev) : null,
  );
}

/** The files of one Durable Object: its table, its bundle and its watchers, shared by every `cwd` view. */
export class DoFileStore implements FileStore {
  readonly transfer: TransferEndpoint;
  readonly id: string;
  private readonly watches = new Set<Watch>();
  private revisionHint = 0;
  private hasWriteCount = false;
  private readonly bundleDirectories = new Set<string>([DO_BUNDLE]);

  constructor(
    readonly storage: DoFileStorage,
    objectId: string,
    private readonly bundle: Readonly<Record<string, string>> = {},
    private readonly blobs?: SessionBlobs,
  ) {
    this.id = `do-sql:${objectId}`;
    for (const file of Object.keys(bundle)) {
      for (let at = parentOf(file); isBelow(at, DO_BUNDLE); at = parentOf(at)) this.bundleDirectories.add(at);
    }
    storage.transactionSync(() => {
      this.hasWriteCount = installFileSchema(storage, !!blobs);
      for (const directory of [DO_WORKSPACE, '/home', DO_HOME, DO_TEMP]) {
        if (!storage.sql.exec('SELECT 1 FROM po_fs_entries WHERE path = ?', directory).toArray().length)
          writeFileEntry(storage, directory, 'directory', null);
      }
      const [meta] = storage.sql.exec('SELECT next_file_rev FROM po_fs_meta WHERE id = 1').toArray();
      if (meta) this.revisionHint = Number(meta.next_file_rev) - 1;
    });
    this.transfer = doFileTransfer(this, blobs);
  }

  view(cwd: string = DO_WORKSPACE): DoFileSystem {
    return new DoFileSystem(this, cwd);
  }

  inBundle(target: string): boolean {
    return target === DO_BUNDLE || isBelow(target, DO_BUNDLE);
  }

  isDurableObjectOwned(_target: string): boolean {
    return true;
  }

  maxFileBytes(): number {
    return this.blobs ? PO_FILE_LIMITS.r2MaxBytes : DO_MAX_FILE_BYTES;
  }

  /** Table rows carry their bytes. */
  load(row: Row): Uint8Array | Promise<Uint8Array> {
    const current = row.content && !row.blobId ? row : this.get(row.path);
    if (row.blobId && current?.blobId !== row.blobId) throw new Error('Workspace blob changed');
    if (current?.blobId) return this.readBlob(current.blobId, 0, current.size);
    return current?.content ?? new Uint8Array();
  }

  async openRange(row: Row, offset: number, length: number) {
    const current = this.get(row.path);
    if (!current?.blobId || current.blobId !== row.blobId || current.fileRev !== row.fileRev)
      throw Object.assign(new Error('Workspace blob changed'), { code: 'ESTALE' });
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > 1024 * 1024 ||
      offset > current.size - length
    )
      throw new Error('Invalid workspace blob range');
    return this.readBlob(current.blobId, offset, length);
  }

  private async readBlob(id: string, offset: number, length: number) {
    if (!this.blobs) throw new Error('Missing workspace blob authority');
    const object = await this.blobs.access.bucket.get(this.blobs.key(id), { range: { offset, length } });
    if (!object || !('body' in object)) throw new Error('Missing workspace blob');
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.length !== length) throw new Error('Truncated workspace blob');
    return bytes;
  }

  get(target: string): Row | undefined {
    if (target === ROOT) return { path: ROOT, kind: 'directory', content: new Uint8Array(), size: 0, mtimeMs: 0 };
    if (this.inBundle(target)) {
      const text = this.bundle[target];
      if (text !== undefined) {
        const content = encoder.encode(text);
        return { path: target, kind: 'file', content, size: content.byteLength, mtimeMs: 0 };
      }
      return this.bundleDirectories.has(target)
        ? { path: target, kind: 'directory', content: new Uint8Array(), size: 0, mtimeMs: 0 }
        : undefined;
    }
    const [row] = this.storage.sql
      .exec(
        'SELECT path, kind, content, size, mtime_ms,storage_mode,blob_id,file_rev FROM po_fs_entries WHERE path = ?',
        target,
      )
      .toArray();
    if (row === undefined) return undefined;
    return {
      path: row.path as string,
      kind: row.kind as Row['kind'],
      ...(row.file_rev != null && { fileRev: Number(row.file_rev) }),
      ...(row.storage_mode === 'r2'
        ? { blobId: String(row.blob_id) }
        : { content: row.content instanceof ArrayBuffer ? new Uint8Array(row.content) : new Uint8Array() }),
      size: row.size as number,
      mtimeMs: row.mtime_ms as number,
    };
  }

  /** Direct children, without fetching file contents. */
  children(directory: string): Row[] {
    if (directory === DO_BUNDLE || isBelow(directory, DO_BUNDLE)) {
      const names = new Set<string>();
      for (const entry of [...Object.keys(this.bundle), ...this.bundleDirectories]) {
        if (parentOf(entry) === directory && entry !== directory) names.add(entry);
      }
      return [...names].map((entry) => this.get(entry)!).filter(Boolean);
    }
    const rows = this.storage.sql
      .exec('SELECT path, kind, size, mtime_ms FROM po_fs_entries WHERE parent = ? ORDER BY path', directory)
      .toArray();
    const found: Row[] = rows.map((row) => ({
      path: String(row.path),
      kind: row.kind as Row['kind'],
      size: Number(row.size),
      mtimeMs: Number(row.mtime_ms),
    }));
    if (directory === ROOT) found.push(this.get(DO_BUNDLE)!);
    return found;
  }

  overwrite(target: string, bytes: Uint8Array): boolean {
    if (bytes.byteLength > (this.blobs ? PO_FILE_LIMITS.inlineCacheLimit : DO_MAX_FILE_BYTES)) return false;
    // Leave room for multiple edits in one clock tick. SQLite, not the clock,
    // enforces monotonicity across restarts, clock rollback and other writers.
    const now = Date.now();
    this.revisionHint = Math.max(this.revisionHint + 1, now * 1000);
    try {
      const cursor = this.storage.sql.exec(
        `UPDATE po_fs_entries SET content = ?, size = ?, mtime_ms = ?, file_rev = ?
        WHERE path = ? AND kind = 'file' AND storage_mode='inline'` + (this.hasWriteCount ? '' : ' RETURNING 1'),
        blob(bytes),
        bytes.byteLength,
        now,
        this.revisionHint,
        target,
      );
      return (cursor.rowsWritten ?? cursor.toArray().length) > 0;
    } catch (error) {
      if (error instanceof Error && error.message.includes('Stale file revision')) return false;
      throw error;
    }
  }

  /** `onlyNew` refuses an existing target in the same transaction, so of two racing writers exactly one wins. */
  put(target: string, kind: Row['kind'], content: Uint8Array | null, onlyNew = false): void | Promise<void> {
    const blobs = this.blobs;
    if (content && content.byteLength > this.maxFileBytes()) throw new RangeError('File exceeds storage limit');
    if (kind === 'directory' && content) throw new Error('Directory cannot have file content');
    let replacingBlob = false;
    if (blobs && kind === 'file' && content) {
      const { sql } = this.storage;
      const [state] = sql
        .exec(
          `SELECT file_rev,storage_mode,size,inline_bytes_total FROM po_fs_meta
        LEFT JOIN po_fs_entries ON path=? WHERE id=1`,
          target,
        )
        .toArray();
      if (onlyNew && state.file_rev != null) throw new DestinationTaken({ target });
      replacingBlob = state.storage_mode === 'r2';
      const previous = state.storage_mode === 'inline' ? Number(state.size) : 0;
      if (needsSpill(content.byteLength, Number(state.inline_bytes_total) - previous)) {
        const size = content.byteLength;
        const parent = parentOf(target);
        const parentRev = this.directoryRevision(parent);
        return blobs.publish(content, (ref, sha256) => {
          const [current] = sql.exec('SELECT file_rev FROM po_fs_entries WHERE path=?', target).toArray();
          if (onlyNew && current) throw new DestinationTaken({ target });
          if ((current?.file_rev ?? null) !== state.file_rev) throw new Error('File changed during blob upload');
          if (parentRev == null || this.directoryRevision(parent) !== parentRev)
            throw new Error('Parent changed during blob upload');
          writeFileEntry(this.storage, target, kind, null, { blobId: ref.blobId, sha256, size });
        });
      }
    }
    this.storage.transactionSync(() => {
      if (onlyNew && this.get(target)) throw new DestinationTaken({ target });
      writeFileEntry(this.storage, target, kind, content);
    });
    if (replacingBlob || !content) return this.scheduleReleases();
  }

  private directoryRevision(target: string) {
    if (target === ROOT) return 0;
    return this.storage.sql
      .exec("SELECT file_rev FROM po_fs_entries WHERE path=? AND kind='directory'", target)
      .toArray()[0]?.file_rev;
  }

  private scheduleReleases(): void | Promise<void> {
    if (this.blobs && this.storage.sql.exec('SELECT 1 FROM po_fs_blob_releases LIMIT 1').toArray().length)
      return this.blobs.access.schedule();
  }

  private removeTree(target: string) {
    this.storage.sql.exec(`DELETE FROM po_fs_entries WHERE ${subtree}`, target, target + '/', target + '0');
  }

  delete(target: string): void | Promise<void> {
    this.storage.transactionSync(() => this.removeTree(target));
    return this.scheduleReleases();
  }

  /** A rename preserves entry identity, including descendant revisions. */
  move(source: string, destination: string, onlyNew = false): void | Promise<void> {
    this.storage.transactionSync(() => {
      if (onlyNew && this.get(destination)) throw new DestinationTaken({ target: destination });
      if (!onlyNew) this.removeTree(destination);
      this.storage.sql.exec(
        `UPDATE po_fs_entries SET path = ? || substr(path, length(?) + 1),
          parent = CASE WHEN path = ? THEN ? ELSE ? || substr(parent, length(?) + 1) END,
          mtime_ms = CASE WHEN path = ? THEN ? ELSE mtime_ms END WHERE ${subtree}`,
        destination,
        source,
        source,
        parentOf(destination),
        destination,
        source,
        source,
        Date.now(),
        source,
        source + '/',
        source + '0',
      );
    });
    return this.scheduleReleases();
  }

  watch(targets: readonly WatchTarget[], onChange: (change: FileChange) => void): FileWatcher {
    const entry: Watch = { targets, onChange, closed: false };
    this.watches.add(entry);
    return {
      mode: 'native',
      stop: async () => {
        entry.closed = true;
        this.watches.delete(entry);
      },
    };
  }

  /**
   * Single-transaction exclusive file creation strictly beneath an existing directory `root`.
   * Throws inside `transactionSync` on any failure so SQLite rolls back newly created descendant dirs,
   * and emits watcher notifications only after commit.
   */
  async createFileExclusiveUnderRoot(
    root: string,
    segments: readonly string[],
    bytes: Uint8Array,
  ): Promise<ExclusiveResult> {
    const inserted: string[] = [];
    const commit = (remote?: { blobId: string; sha256: string; size: number }) => {
      const rootRow = this.get(root);
      if (!rootRow) throw new TxAbort({ code: 'not_found', message: 'Checkout root does not exist', at: root });
      if (rootRow.kind !== 'directory')
        throw new TxAbort({ code: 'not_directory', message: 'Checkout root is not a directory', at: root });

      let current = root;
      for (let i = 0; i < segments.length - 1; i += 1) {
        current = current === ROOT ? `/${segments[i]!}` : `${current}/${segments[i]!}`;
        const existing = this.get(current);
        if (!existing) {
          writeFileEntry(this.storage, current, 'directory', null);
          inserted.push(current);
        } else if (existing.kind !== 'directory') {
          throw new TxAbort({ code: 'not_directory', message: 'Ancestor path is not a directory', at: current });
        }
      }

      const leaf = segments.at(-1)!;
      const location = current === ROOT ? `/${leaf}` : `${current}/${leaf}`;
      if (bytes.byteLength > this.maxFileBytes()) {
        throw new TxAbort({ code: 'invalid', message: 'File exceeds Durable Object size limit', at: location });
      }
      if (this.get(location)) {
        // Existing file: abort transaction so any newly created descendant dirs roll back cleanly.
        throw new DestinationTaken({ target: location });
      }
      writeFileEntry(this.storage, location, 'file', remote ? null : bytes, remote);
      inserted.push(location);
    };
    try {
      const [meta] = this.blobs
        ? this.storage.sql.exec('SELECT inline_bytes_total FROM po_fs_meta WHERE id=1').toArray()
        : [];
      if (
        this.blobs &&
        bytes.byteLength <= this.maxFileBytes() &&
        needsSpill(bytes.byteLength, Number(meta.inline_bytes_total))
      ) {
        const location = (root === ROOT ? '' : root) + '/' + segments.join('/');
        if (this.get(location)) return { ok: true, created: false, paths: [] };
        const rootRev = this.directoryRevision(root);
        const size = bytes.byteLength;
        await this.blobs.publish(bytes, (ref, sha256) => {
          if (this.directoryRevision(root) !== rootRev)
            throw new TxAbort({ code: 'not_found', message: 'Checkout root changed', at: root });
          commit({ blobId: ref.blobId, sha256, size });
        });
      } else this.storage.transactionSync(() => commit());
    } catch (error) {
      if (error instanceof DestinationTaken) {
        return { ok: true, created: false, paths: [] };
      }
      if (error instanceof TxAbort) {
        return { ok: false, code: error.code, message: error.message, at: error.at };
      }
      throw error instanceof Error ? error : new Error('Durable Object transaction failed', { cause: error });
    }

    this.changed(...inserted);
    return { ok: true, created: true, paths: inserted };
  }

  /** Reports changed paths to every watcher that covers them, after the change commits. */
  changed(...paths: string[]): void {
    for (const entry of this.watches) {
      const reported = paths.filter((changed) => entry.targets.some((target) => covers(target, changed)));
      if (reported.length === 0) continue;
      queueMicrotask(() => {
        if (!entry.closed) entry.onChange({ kind: 'paths', paths: reported });
      });
    }
  }
}

/** A changed path concerns a target when it is the target, one of its ancestors, or an entry it watches. */
function covers(target: WatchTarget, changed: string): boolean {
  if (changed === target.path || isBelow(target.path, changed)) return true;
  if (!isBelow(changed, target.path)) return false;
  const below = changed.slice(target.path === ROOT ? 1 : target.path.length + 1).split('/');
  if (!target.recursive && below.length > 1) return false;
  return !below.some(
    (name) => (target.exclude?.hidden === true && name.startsWith('.')) || target.exclude?.names?.includes(name),
  );
}

class DoTextLineReader implements TextLineReader {
  private readonly lines: string[];
  private readonly terminatedLast: boolean;
  private closed = false;

  constructor(
    content: Uint8Array,
    private readonly at: string,
  ) {
    const decoder = new StreamDecoder();
    const text = decoder.decode(content) + decoder.decode();
    this.lines = text === '' ? [] : text.split('\n');
    this.terminatedLast = text.endsWith('\n');
    if (this.terminatedLast) this.lines.pop();
  }

  async readLine(context: Context): Result_<TextLine | undefined> {
    const stop = aborted(context, this.at);
    if (stop) return stop;
    if (this.closed) return fail('invalid', 'Text line reader is closed', this.at);
    const text = this.lines.shift();
    if (text === undefined) return ok(undefined);
    return ok({ text, terminated: this.lines.length > 0 || this.terminatedLast });
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** Reads the bytes the file held when it was opened, as an open descriptor would after a rename. */
class DoBinaryReader implements BinaryReader {
  private closed = false;

  constructor(
    private readonly storeId: string,
    private readonly row: Row,
    private readonly content: Uint8Array | ((offset: number, length: number) => Promise<Uint8Array>),
  ) {}

  async info(context: Context): Result_<FileInfo> {
    const stop = aborted(context, this.row.path);
    if (stop) return stop;
    if (this.closed) return fail('invalid', 'Binary reader is closed', this.row.path);
    const { path, r2Version, fileRev, vfsRev } = this.row;
    // Bind the validator to the store and path without exposing physical identifiers.
    const prefix = new TextEncoder().encode(JSON.stringify([this.storeId, path, r2Version, fileRev, vfsRev]));
    const extra = fileRev == null && vfsRev == null && typeof this.content !== 'function' ? this.content : undefined;
    const input = new Uint8Array(prefix.byteLength + (extra?.byteLength ?? 0));
    input.set(prefix);
    if (extra) input.set(extra, prefix.byteLength);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
    let versionToken = '';
    for (const byte of hash) versionToken += byte.toString(16).padStart(2, '0');
    return ok({ ...infoOf(this.row), versionToken });
  }

  async read(offset: number, length: number, context: Context): Result_<Uint8Array> {
    const stop = aborted(context, this.row.path);
    if (stop) return stop;
    if (this.closed) return fail('invalid', 'Binary reader is closed', this.row.path);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0)
      return fail('invalid', 'Offset and length must be non-negative safe integers', this.row.path);
    if (typeof this.content !== 'function') return ok(this.content.slice(offset, offset + length));
    if (!length || offset >= this.row.size) return ok(new Uint8Array());
    const count = Math.min(length, this.row.size - offset);
    try {
      const bytes = await this.content(offset, count);
      return aborted(context, this.row.path) ?? ok(bytes);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESTALE')
        return err(
          new FileError({
            code: 'invalid',
            message: 'File changed during read',
            path: this.row.path,
            cause: error,
            nativeCode: 'ESTALE',
          }),
        );
      return fail('invalid', error instanceof Error ? error.message : 'Range read failed', this.row.path);
    }
  }

  async scanLines(options: { startLine: number; endLine?: number }, context: Context): Result_<LineScan> {
    const stop = aborted(context, this.row.path);
    if (stop) return stop;
    if (this.closed) return fail('invalid', 'Binary reader is closed', this.row.path);
    let scanner: LineScanner;
    try {
      scanner = new LineScanner(options.startLine, options.endLine);
    } catch {
      return fail('invalid', 'Invalid line range', this.row.path);
    }
    if (typeof this.content !== 'function') scanner.push(this.content);
    else
      for (let offset = 0; offset < this.row.size; offset += 1024 * 1024) {
        const chunk = await this.read(offset, 1024 * 1024, context);
        if (!chunk.ok) return chunk;
        scanner.push(chunk.value);
      }
    return ok(scanner.finish());
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** Lists the names present at open, skipping any removed before its page is read. */
class DoDirReader implements DirReader {
  private closed = false;

  constructor(
    private readonly store: FileStore,
    private readonly at: string,
    private readonly pending: string[],
  ) {}

  async next(maxEntries: number, context: Context): Result_<{ entries: FileInfo[]; done: boolean }> {
    const stop = aborted(context, this.at);
    if (stop) return stop;
    if (this.closed) return fail('invalid', 'Directory reader is closed', this.at);
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0)
      return fail('invalid', 'maxEntries must be a positive safe integer', this.at);
    const entries: FileInfo[] = [];
    while (entries.length < maxEntries && this.pending.length > 0) {
      const row = await this.store.get(this.pending.shift()!);
      if (row) entries.push(infoOf(row));
    }
    return ok({ entries, done: this.pending.length === 0 });
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class DoFileSystem implements FileSystem {
  readonly id: string;

  constructor(
    private readonly store: FileStore,
    public cwd: string,
  ) {
    this.id = store.id;
  }

  /** POSIX-normalised absolute path; a path climbing above the root is refused, never clamped. */
  private resolve(input: string): Result<string, FileError> {
    let raw = input;
    if (raw === '~') raw = DO_HOME;
    else if (raw.startsWith('~/')) raw = `${DO_HOME}/${raw.slice(2)}`;
    else if (raw.startsWith('file://')) {
      try {
        raw = decodeURIComponent(new URL(raw).pathname);
      } catch {
        // Like Node, a malformed URL stays an ordinary path so the call still returns a result.
        raw = input;
      }
    }
    if (raw.includes('\0')) return fail('invalid', 'Path contains a NUL byte', input);
    const parts: string[] = [];
    for (const segment of (durableObjectPath.isAbsolute(raw) ? raw : `${this.cwd}/${raw}`).split('/')) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') {
        if (parts.length === 0) return fail('permission_denied', 'Path escapes the file system root', input);
        parts.pop();
      } else parts.push(segment);
    }
    return ok(`/${parts.join('/')}`);
  }

  private start(input: string, context: Context): Result<string, FileError> {
    const resolved = this.resolve(input);
    if (!resolved.ok) return resolved;
    return aborted(context, resolved.value) ?? resolved;
  }

  private writable(target: string): Result<never, FileError> | undefined {
    if (target === ROOT || this.store.inBundle(target))
      return fail('permission_denied', 'This path is read-only', target);
    return undefined;
  }

  /** `mkdir -p` of a directory, failing where a file stands in the way. */
  private async ensureDirectory(target: string): Result_<void> {
    const missing: string[] = [];
    for (let at = target; ; at = parentOf(at)) {
      const row = await this.store.get(at);
      if (row?.kind === 'file') return fail('not_directory', 'A path component is a file', at);
      if (row) break;
      missing.unshift(at);
    }
    for (const at of missing) {
      const denied = this.writable(at);
      if (denied) return denied;
      await this.store.put(at, 'directory', null);
    }
    if (missing.length > 0) this.store.changed(...missing);
    return ok(undefined);
  }

  private async file(target: string): Result_<Row> {
    const row = await this.store.get(target);
    if (!row) return fail('not_found', 'No such file', target);
    if (row.kind === 'directory') return fail('is_directory', 'Is a directory', target);
    return ok(row);
  }

  /** The bytes of a file, refusing one too large to hold in the object's memory. */
  private async content(target: string): Result_<{ row: Row; bytes: Uint8Array }> {
    const row = await this.file(target);
    if (!row.ok) return row;
    const limit = this.store.maxFileBytes(target);
    if (row.value.size > limit) return fail('invalid', `Files are read whole up to ${limit} bytes`, target);
    return ok({ row: row.value, bytes: await this.store.load(row.value) });
  }

  private async writeBytes(target: string, content: Uint8Array): Result_<void> {
    const denied = this.writable(target);
    if (denied) return denied;
    const limit = this.store.maxFileBytes(target);
    if (content.byteLength > limit) return fail('invalid', `Files are limited to ${limit} bytes`, target);
    if (this.store instanceof DoFileStore && this.store.overwrite(target, content)) {
      this.store.changed(target);
      return ok(undefined);
    }
    const parent = await this.ensureDirectory(parentOf(target));
    if (!parent.ok) return parent;
    if ((await this.store.get(target))?.kind === 'directory') return fail('is_directory', 'Is a directory', target);
    await this.store.put(target, 'file', content);
    this.store.changed(target);
    return ok(undefined);
  }

  async absolutePath(input: string, _context: Context): Result_<string> {
    return this.resolve(input);
  }

  async joinPath(parts: string[], _context: Context): Result_<string> {
    return ok(durableObjectPath.join(...parts));
  }

  async readTextFile(input: string, context: Context): Result_<string> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const read = await this.content(target.value);
    // Like Node's utf8 read, a byte-order mark stays in the text.
    return read.ok ? ok(new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(read.value.bytes)) : read;
  }

  async openTextLineReader(input: string, context: Context): Result_<TextLineReader> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const read = await this.content(target.value);
    return read.ok ? ok(new DoTextLineReader(read.value.bytes, target.value)) : read;
  }

  async readTextLines(input: string, options: { maxLines?: number } | undefined, context: Context): Result_<string[]> {
    if (options?.maxLines !== undefined && options.maxLines <= 0) return ok([]);
    const opened = await this.openTextLineReader(input, context);
    if (!opened.ok) return opened;
    const lines: string[] = [];
    while (options?.maxLines === undefined || lines.length < options.maxLines) {
      const line = await opened.value.readLine(context);
      if (!line.ok) return line;
      if (line.value === undefined) break;
      lines.push(line.value.text);
    }
    return ok(lines);
  }

  async readBinaryFile(input: string, context: Context): Result_<Uint8Array> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const read = await this.content(target.value);
    return read.ok ? ok(read.value.bytes) : read;
  }

  async openBinaryReader(
    input: string,
    _options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Result_<BinaryReader> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const result = await this.file(target.value);
    if (!result.ok) return result;
    const row = result.value;
    if ((row.r2Version || row.blobId || row.vfsRev != null) && this.store.openRange) {
      const reader = new DoBinaryReader(this.store.id, row, (offset, length) =>
        this.store.openRange!(row, offset, length),
      );
      // Keep small Computer readers usable after a rename, without an unbounded load.
      if (row.vfsRev == null || row.size > PO_FILE_LIMITS.inlineCacheLimit) return ok(reader);
      const snapshot = await reader.read(0, row.size, context);
      return snapshot.ok ? ok(new DoBinaryReader(this.store.id, row, snapshot.value)) : snapshot;
    }
    if (row.size > this.store.maxFileBytes(target.value)) return fail('invalid', 'File too large', target.value);
    return ok(new DoBinaryReader(this.store.id, row, await this.store.load(row)));
  }

  async writeSpaceStream(input: string, body: ReadableStream<Uint8Array>, options: SpaceUploadOptions) {
    options.signal?.throwIfAborted();
    const target = this.resolve(input);
    if (!target.ok || this.writable(target.value) || !this.store.writeSpaceStream)
      throw new Error('Invalid Space upload target');
    const parent = await this.ensureDirectory(parentOf(target.value));
    if (!parent.ok) throw new Error('Invalid Space upload directory');
    const result = await this.store.writeSpaceStream(target.value, body, options);
    this.store.changed(target.value);
    return result;
  }

  async writeFile(input: string, content: string | Uint8Array, context: Context): Result_<void> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    return this.writeBytes(target.value, bytesOf(content));
  }

  async writeFileWithOptions(
    input: string,
    content: string | Uint8Array,
    options: { flag?: string; mode?: number; createParentDirs?: boolean } | undefined,
    context: Context,
  ): Result_<void> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    if (options?.mode !== undefined) {
      return fail('not_supported', 'POSIX permission modes are not supported on Durable Object storage', target.value);
    }
    const flag = options?.flag ?? 'w';
    if (flag !== 'w' && flag !== 'wx' && flag !== 'a' && flag !== 'ax') {
      return fail('not_supported', `Unsupported write flag "${flag}" on Durable Object storage`, target.value);
    }
    const denied = this.writable(target.value);
    if (denied) return denied;
    const bytes = bytesOf(content);
    const limit = this.store.maxFileBytes(target.value);
    if (bytes.byteLength > limit) {
      return fail('invalid', `Files are limited to ${limit} bytes`, target.value);
    }
    const parentPath = parentOf(target.value);
    if (options?.createParentDirs === true) {
      const parent = await this.ensureDirectory(parentPath);
      if (!parent.ok) return parent;
    } else {
      const parent = await this.store.get(parentPath);
      if (!parent) return fail('not_found', 'No such directory', parentPath);
      if (parent.kind !== 'directory') return fail('not_directory', 'Not a directory', parentPath);
    }
    const exclusive = flag === 'wx' || flag === 'ax';
    if (exclusive) {
      try {
        await this.store.put(target.value, 'file', bytes, true);
      } catch (error) {
        if (error instanceof DestinationTaken) return fail('already_exists', 'File exists', target.value);
        throw error instanceof Error ? error : new Error('File write failed.', { cause: error });
      }
      this.store.changed(target.value);
      return ok(undefined);
    }
    if (flag === 'a') {
      const existing = await this.store.get(target.value);
      if (existing?.kind === 'directory') return fail('is_directory', 'Is a directory', target.value);
      const read = existing ? await this.content(target.value) : undefined;
      if (read && !read.ok) return read;
      const before = read?.value.bytes ?? new Uint8Array();
      if (before.byteLength + bytes.byteLength > limit) {
        return fail('invalid', `Files are limited to ${limit} bytes`, target.value);
      }
      const joined = new Uint8Array(before.byteLength + bytes.byteLength);
      joined.set(before);
      joined.set(bytes, before.byteLength);
      await this.store.put(target.value, 'file', joined);
      this.store.changed(target.value);
      return ok(undefined);
    }
    if ((await this.store.get(target.value))?.kind === 'directory') {
      return fail('is_directory', 'Is a directory', target.value);
    }
    await this.store.put(target.value, 'file', bytes);
    this.store.changed(target.value);
    return ok(undefined);
  }

  async appendFile(input: string, content: string | Uint8Array, context: Context): Result_<void> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const existing = await this.store.get(target.value);
    if (existing?.kind === 'directory') return fail('is_directory', 'Is a directory', target.value);
    const read = existing ? await this.content(target.value) : undefined;
    if (read && !read.ok) return read;
    const before = read?.value.bytes ?? new Uint8Array();
    const added = bytesOf(content);
    const limit = this.store.maxFileBytes(target.value);
    if (before.byteLength + added.byteLength > limit)
      return fail('invalid', `Files are limited to ${limit} bytes`, target.value);
    const joined = new Uint8Array(before.byteLength + added.byteLength);
    joined.set(before);
    joined.set(added, before.byteLength);
    return this.writeBytes(target.value, joined);
  }

  async truncateFile(input: string, size: number, context: Context): Result_<void> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    if (!Number.isSafeInteger(size) || size < 0)
      return fail('invalid', 'File size must be a non-negative safe integer', target.value);
    const limit = this.store.maxFileBytes(target.value);
    if (size > limit) return fail('invalid', `Files are limited to ${limit} bytes`, target.value);
    const read = await this.content(target.value);
    if (!read.ok) return read;
    const resized = new Uint8Array(size);
    resized.set(read.value.bytes.subarray(0, size));
    return this.writeBytes(target.value, resized);
  }

  async flushFile(input: string, context: Context): Result_<void> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const row = await this.file(target.value);
    return row.ok ? ok(undefined) : row;
  }

  async flushDir(input: string, context: Context): Result_<void> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const row = await this.store.get(target.value);
    if (!row) return fail('not_found', 'No such directory', target.value);
    if (row.kind !== 'directory') return fail('not_directory', 'Not a directory', target.value);
    return ok(undefined);
  }

  async renameFile(sourcePath: string, destinationPath: string, context: Context): Result_<void> {
    const renamed = await this.rename(sourcePath, destinationPath, context, false);
    if (!renamed.ok) return renamed;
    return renamed.value ? ok(undefined) : fail('already_exists', 'File exists', destinationPath);
  }

  /** False means the destination already exists. The source is retained. */
  async renameFileExclusive(sourcePath: string, destinationPath: string, context: Context): Result_<boolean> {
    return this.rename(sourcePath, destinationPath, context, true);
  }

  /**
   * Single-transaction exclusive file creation strictly beneath an existing DO-owned directory `rootPath`.
   * Rejects `/bundle` read-only targets before invoking `DoFileStore`.
   */
  async createFileExclusiveUnderRoot(
    rootPath: string,
    relativePath: string,
    content: string | Uint8Array,
    context: Context,
  ): Result_<boolean> {
    const resolvedRoot = this.start(rootPath, context);
    if (!resolvedRoot.ok) return resolvedRoot;
    const segments = relativePath.replace(/\\/gu, '/').split('/').filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
      return fail('invalid', 'Invalid relative path', relativePath);
    }
    const location =
      resolvedRoot.value === ROOT ? `/${segments.join('/')}` : `${resolvedRoot.value}/${segments.join('/')}`;
    if (this.store.inBundle(resolvedRoot.value) || this.store.inBundle(location)) {
      return fail('permission_denied', 'Bundle is read-only', location);
    }
    if (!this.store.createFileExclusiveUnderRoot) {
      return fail('invalid', 'Exclusive confined creation is unavailable on this store', location);
    }
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    const outcome = await this.store.createFileExclusiveUnderRoot(resolvedRoot.value, segments, bytes);
    if (!outcome.ok) {
      return fail(outcome.code, outcome.message, outcome.at);
    }
    return ok(outcome.created);
  }

  private async rename(
    sourcePath: string,
    destinationPath: string,
    context: Context,
    onlyNew: boolean,
  ): Result_<boolean> {
    const source = this.resolve(sourcePath);
    if (!source.ok) return source;
    const destination = this.start(destinationPath, context);
    if (!destination.ok) return destination;
    const denied = this.writable(source.value) ?? this.writable(destination.value);
    if (denied) return denied;
    const from = await this.store.get(source.value);
    if (!from) return fail('not_found', 'No such file or directory', source.value);
    if (source.value === destination.value) return ok(!onlyNew);
    if (isBelow(destination.value, source.value))
      return fail('invalid', 'Cannot move a directory into itself', destination.value);
    const parent = await this.store.get(parentOf(destination.value));
    if (!parent) return fail('not_found', 'No such directory', parentOf(destination.value));
    if (parent.kind !== 'directory') return fail('not_directory', 'Not a directory', parentOf(destination.value));
    const to = await this.store.get(destination.value);
    if (onlyNew && to !== undefined) return ok(false);
    if (to?.kind === 'directory' && from.kind === 'file')
      return fail('is_directory', 'Is a directory', destination.value);
    if (to?.kind === 'file' && from.kind === 'directory')
      return fail('not_directory', 'Not a directory', destination.value);
    // A move between stores copies the file, so it must fit where it lands.
    if (from.kind === 'file' && from.size > this.store.maxFileBytes(destination.value))
      return fail(
        'invalid',
        `Files are limited to ${this.store.maxFileBytes(destination.value)} bytes here`,
        destination.value,
      );
    if (to?.kind === 'directory' && (await this.store.children(destination.value)).length > 0)
      return fail('not_empty', 'Directory not empty', destination.value);
    // A rename over an existing file replaces it; one to an absent name must not replace what another writer of a
    // shared store put there meanwhile.
    try {
      await this.store.move(source.value, destination.value, to === undefined);
    } catch (error) {
      if (error instanceof DestinationTaken) return ok(false);
      throw error instanceof Error ? error : new Error('File rename failed.', { cause: error });
    }
    this.store.changed(source.value, destination.value);
    return ok(true);
  }

  async fileInfo(input: string, context: Context): Result_<FileInfo> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const row = await this.store.get(target.value);
    return row ? ok(infoOf(row)) : fail('not_found', 'No such file or directory', target.value);
  }

  async statInfo(input: string, context: Context): Result_<FileInfo> {
    return this.fileInfo(input, context);
  }

  async copyFile(
    sourcePath: string,
    destinationPath: string,
    options: { mode?: number } | undefined,
    context: Context,
  ): Result_<void> {
    const source = this.start(sourcePath, context);
    if (!source.ok) return source;
    const destination = this.start(destinationPath, context);
    if (!destination.ok) return destination;
    const mode = options?.mode ?? 0;
    if ((mode & ~7) !== 0) {
      return fail('invalid', 'Invalid copyFile mode', destination.value);
    }
    if ((mode & 4) !== 0) {
      return fail(
        'not_supported',
        'COPYFILE_FICLONE_FORCE is not supported on Durable Object storage',
        destination.value,
      );
    }
    const denied = this.writable(destination.value);
    if (denied) return denied;
    const read = await this.content(source.value);
    if (!read.ok) return read;
    if (read.value.bytes.byteLength > this.store.maxFileBytes(destination.value)) {
      return fail(
        'invalid',
        `Files are limited to ${this.store.maxFileBytes(destination.value)} bytes here`,
        destination.value,
      );
    }
    const parentPath = parentOf(destination.value);
    const parent = await this.store.get(parentPath);
    if (!parent) return fail('not_found', 'No such directory', parentPath);
    if (parent.kind !== 'directory') return fail('not_directory', 'Not a directory', parentPath);
    const exclusive = (mode & 1) !== 0;
    const existing = await this.store.get(destination.value);
    if (exclusive && existing !== undefined) {
      return fail('already_exists', 'File exists', destination.value);
    }
    if (existing?.kind === 'directory') {
      return fail('is_directory', 'Is a directory', destination.value);
    }
    try {
      await this.store.put(destination.value, 'file', read.value.bytes, exclusive);
    } catch (error) {
      if (error instanceof DestinationTaken) return fail('already_exists', 'File exists', destination.value);
      throw error instanceof Error ? error : new Error('File copy failed.', { cause: error });
    }
    this.store.changed(destination.value);
    return ok(undefined);
  }

  async access(input: string, mode: number | undefined, context: Context): Result_<void> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const mask = mode ?? 0;
    if (mask !== 0) {
      return fail('not_supported', 'POSIX permission checks are not supported on Durable Object storage', target.value);
    }
    const row = await this.store.get(target.value);
    return row ? ok(undefined) : fail('not_found', 'No such file or directory', target.value);
  }

  private async directory(target: string): Result_<Row[]> {
    const row = await this.store.get(target);
    if (!row) return fail('not_found', 'No such directory', target);
    if (row.kind !== 'directory') return fail('not_directory', 'Not a directory', target);
    return ok(await this.store.children(target));
  }

  async listDir(input: string, context: Context): Result_<FileInfo[]> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const rows = await this.directory(target.value);
    return rows.ok ? ok(rows.value.map(infoOf)) : rows;
  }

  async openDirReader(input: string, context: Context): Result_<DirReader> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const rows = await this.directory(target.value);
    if (!rows.ok) return rows;
    return ok(
      new DoDirReader(
        this.store,
        target.value,
        rows.value.map((row) => row.path),
      ),
    );
  }

  async watch(
    targets: readonly WatchTarget[],
    onChange: (change: FileChange) => void,
    context: Context,
  ): Result_<FileWatcher> {
    const stop = aborted(context);
    if (stop) return stop;
    const resolved: WatchTarget[] = [];
    for (const target of targets) {
      const at = this.resolve(target.path);
      if (!at.ok) return at;
      resolved.push({ ...target, path: at.value });
    }
    return ok(this.store.watch(resolved, onChange));
  }

  /** Symbolic links are followed by the store, so the canonical path is the resolved path of an existing entry. */
  async canonicalPath(input: string, context: Context): Result_<string> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    return (await this.store.get(target.value)) ? target : fail('not_found', 'No such file or directory', target.value);
  }

  /** Durable Object storage has no POSIX modes: the path must exist, and nothing changes. */
  async setMode(input: string, _mode: number, context: Context): Result_<void> {
    const found = await this.exists(input, context);
    if (!found.ok) return found;
    return found.value ? ok(undefined) : fail('not_found', 'No such file or directory', input);
  }

  async exists(input: string, context: Context): Result_<boolean> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    return ok((await this.store.get(target.value)) !== undefined);
  }

  async createDir(
    input: string,
    options: { recursive?: boolean; mode?: number } | undefined,
    context: Context,
  ): Result_<void> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    if (options?.mode !== undefined) {
      return fail('not_supported', 'POSIX permission modes are not supported on Durable Object storage', target.value);
    }
    const existing = await this.store.get(target.value);
    if (options?.recursive ?? true) {
      if (existing?.kind === 'file') return fail('already_exists', 'File exists', target.value);
      return existing ? ok(undefined) : this.ensureDirectory(target.value);
    }
    if (existing) return fail('already_exists', 'File exists', target.value);
    const parent = await this.store.get(parentOf(target.value));
    if (!parent) return fail('not_found', 'No such directory', parentOf(target.value));
    if (parent.kind !== 'directory') return fail('not_directory', 'Not a directory', parentOf(target.value));
    const denied = this.writable(target.value);
    if (denied) return denied;
    // Exclusive like mkdir: a folder another writer created since the check above fails this call.
    try {
      await this.store.put(target.value, 'directory', null, true);
    } catch (error) {
      if (error instanceof DestinationTaken) return fail('already_exists', 'File exists', target.value);
      throw error instanceof Error ? error : new Error('Folder creation failed.', { cause: error });
    }
    this.store.changed(target.value);
    return ok(undefined);
  }

  async remove(
    input: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Result_<void> {
    const target = this.start(input, context);
    if (!target.ok) return target;
    const denied = this.writable(target.value);
    if (denied) return denied;
    const row = await this.store.get(target.value);
    if (!row) return options?.force ? ok(undefined) : fail('not_found', 'No such file or directory', target.value);
    if (row.kind === 'directory' && !options?.recursive)
      return fail('is_directory', 'Removing a directory needs recursive', target.value);
    await this.store.delete(target.value);
    this.store.changed(target.value);
    return ok(undefined);
  }

  async createTempDir(prefix: string | undefined, context: Context): Result_<string> {
    const stop = aborted(context);
    if (stop) return stop;
    const target = `${DO_TEMP}/${prefix ?? 'tmp-'}${crypto.randomUUID().slice(0, 8)}`;
    const created = await this.ensureDirectory(target);
    return created.ok ? ok(target) : created;
  }

  async createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context): Result_<string> {
    const directory = await this.createTempDir('tmp-', context);
    if (!directory.ok) return directory;
    const target = `${directory.value}/${options?.prefix ?? ''}${crypto.randomUUID()}${options?.suffix ?? ''}`;
    const written = await this.writeBytes(target, new Uint8Array());
    return written.ok ? ok(target) : written;
  }

  async cleanup(_context: Context): Promise<void> {}
}
