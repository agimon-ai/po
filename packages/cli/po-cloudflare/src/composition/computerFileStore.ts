import type { FileChange, FileWatcher, WatchTarget } from '@agimon-ai/po-agent/env';
import type { Workspace } from '@cloudflare/computer';
// `/workspace` in Computer's Workspace store (the `vfs_*` tables of the same Durable Object SQLite), which the session
// container mounts. Every other path stays in Po's table. `DoFileSystem` keeps one set of path and error rules over both.
import { createHash } from 'virtual:po-worker-crypto';

import { DestinationTaken } from '../dataTypes/doFileSystemErrors';
import { DO_WORKSPACE, type DoFileStorage, type DoFileStore, type FileRow, type FileStore } from './doFileSystem';
import { durableObjectPath } from './durableObjectPath';
import { TransferAdapter, type TransferEndpoint } from './transferAdapter';
import type { TransferOp } from './transferOps';
import { VfsJournal } from './vfsJournal';
import type { VfsSync } from './vfsSync';

type ComputerFiles = Workspace['fs'];

// ponytail: whole-file reads and writes stop at 32 MiB to stay inside the object's 128 MiB memory. Larger files are
// for the container's shell; raise this only with ranged reads in `DoBinaryReader`.
export const COMPUTER_MAX_FILE_BYTES = 32 * 1024 * 1024;

const codeOf = (error: unknown) => String((error as { code?: unknown })?.code);
const isMissing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes(codeOf(error));
/**
 * A second store under `/workspace`: Computer's, or a subagent's view of its parent's. `onlyNew` asks a store shared
 * with other objects (the artifacts bucket) to write only where nothing is yet, throwing `DestinationTaken` otherwise.
 */
export interface WorkspaceRows {
  readonly transfer?: TransferEndpoint;
  writeSpaceStream?: import('./spaceUpload').SpaceStreamWriter;
  maxFileBytes(): number;
  get(target: string): Promise<FileRow | undefined>;
  children(directory: string): Promise<FileRow[]>;
  openRange?(row: FileRow, offset: number, length: number): Promise<Uint8Array>;
  load(row: FileRow): Promise<Uint8Array>;
  put(target: string, kind: FileRow['kind'], content: Uint8Array | null, onlyNew?: boolean): Promise<void>;
  delete(target: string): Promise<void>;
  move(source: string, destination: string, onlyNew?: boolean): Promise<void>;
}
/** Computer's file store seen as Po rows. Symbolic links the container makes are followed by `stat`. */
export class ComputerFileStore implements WorkspaceRows {
  private root: Promise<void> | undefined;

  // Existing SQLite workspaces remain accessible. Phase 6 must check this before enabling eviction,
  // not in a pre-eviction callback: abrupt termination can skip every callback.
  static requireDurability(sync?: VfsSync, check?: () => undefined): void {
    if (!sync) throw new Error('ComputerFileStore durability blocked: no verified workspace-sync journal');
    sync.withCleanWorkspace(check);
  }

  readonly transfer: TransferEndpoint;
  private readonly journal: VfsJournal;

  constructor(
    private readonly files: ComputerFiles,
    sync?: VfsSync,
  ) {
    // v1 has the same DO-local revision fence, but no backup or eviction authority.
    this.journal = sync?.journal ?? new VfsJournal(files.db);
    const authority = sync
      ? 'computer_vfs:' + JSON.stringify([sync.scope.org, sync.scope.workspace, sync.scope.session])
      : 'computer_vfs:local';
    this.transfer = computerTransfer(files, this.journal, authority, () => this.ready());
  }

  maxFileBytes(): number {
    return COMPUTER_MAX_FILE_BYTES;
  }

  /** Computer's store starts empty, so `/workspace` is created on first use. */
  private ready(): Promise<void> {
    this.root ??= this.files.mkdir(DO_WORKSPACE, { recursive: true }).catch((error: unknown) => {
      this.root = undefined;
      throw error instanceof Error ? error : new Error('Failed to initialize workspace root.', { cause: error });
    });
    return this.root;
  }

  async get(target: string): Promise<FileRow | undefined> {
    await this.ready();
    try {
      // Computer's stat caches missing paths, but commands write through a separate database handle. lstat bypasses
      // that resolve cache, so directories and files created by the container become visible to plugin discovery.
      const entry = await this.files.lstat(target);
      const stat = entry.isSymbolicLink ? await this.files.stat(target) : entry;
      return {
        ...(stat.isDirectory ? {} : { vfsRev: this.revision(target, stat.inode) }),
        path: target,
        kind: stat.isDirectory ? 'directory' : 'file',
        size: stat.isDirectory ? 0 : stat.size,
        mtimeMs: stat.mtime,
      };
    } catch (error) {
      // A missing entry, or a file where a directory was expected, is an absent row; anything else is a real failure.
      if (isMissing(error)) return undefined;
      throw error instanceof Error ? error : new Error('Failed to read workspace entry.', { cause: error });
    }
  }

  async children(directory: string): Promise<FileRow[]> {
    await this.ready();
    return (await this.files.readdir(directory)).map((entry) => ({
      path: durableObjectPath.join(directory, entry.name),
      kind: entry.isDirectory ? 'directory' : 'file',
      size: entry.isDirectory ? 0 : entry.size,
      mtimeMs: entry.mtime,
    }));
  }

  private revision(target: string, inode: number) {
    // For a followed link, pin the resolved file, never the symlink's own metadata.
    const [pin] = this.files.db.sql
      .exec('SELECT vfs_rev FROM po_vfs_journal WHERE inode=? ORDER BY path=? DESC, path LIMIT 1', inode, target)
      .toArray();
    if (typeof pin?.vfs_rev !== 'number') throw staleVfs();
    return pin.vfs_rev;
  }

  async openRange(row: FileRow, offset: number, length: number): Promise<Uint8Array> {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > 1024 * 1024 ||
      offset > row.size - length
    )
      throw new RangeError('Invalid VFS range');
    const current = await this.get(row.path);
    if (row.vfsRev === undefined || current?.vfsRev !== row.vfsRev || current.size !== row.size) throw staleVfs();
    if (!length) return new Uint8Array();
    // Slice in SQLite and return a single blob, avoiding a second chunk buffer in the isolate.
    const end = offset + length;
    const [part] = this.files.db.sql
      .exec(
        `SELECT CAST(group_concat(slice, '') AS BLOB) AS bytes FROM (
        SELECT substr(b.bytes, max(0, ? - c.idx*524288) + 1,
          min(?, (c.idx+1)*524288) - max(?, c.idx*524288)) AS slice
        FROM po_vfs_journal j JOIN vfs_chunks c ON c.inode=j.inode
        JOIN vfs_blob_bytes b ON b.hash=c.hash
        WHERE j.vfs_rev=? AND c.idx BETWEEN ? AND ? ORDER BY c.idx
      )`,
        offset,
        end,
        offset,
        row.vfsRev,
        Math.floor(offset / 524288),
        Math.floor((end - 1) / 524288),
      )
      .toArray();
    if (!(part?.bytes instanceof ArrayBuffer) || part.bytes.byteLength !== length) throw staleVfs();
    return new Uint8Array(part.bytes);
  }

  async load(row: FileRow): Promise<Uint8Array> {
    return new Uint8Array(await new Response(await this.files.readFile(row.path)).arrayBuffer());
  }

  async put(target: string, kind: FileRow['kind'], content: Uint8Array | null, onlyNew = false): Promise<void> {
    await this.ready();
    try {
      if (kind === 'file') {
        await this.files.writeFile(target, content ?? new Uint8Array(), { exclusive: onlyNew });
        return;
      }
      await this.files.mkdir(target);
    } catch (error) {
      // mkdir without recursive checks and creates in one transaction, so EEXIST means another writer got there first.
      if (onlyNew && codeOf(error) === 'EEXIST') throw new DestinationTaken({ target });
      throw error instanceof Error ? error : new Error('Failed to write workspace entry.', { cause: error });
    }
  }

  directoryRevision(target: string) {
    const row = this.journal.get(target);
    return row?.kind === 'dir' ? row.vfs_rev : undefined;
  }

  async removeEmpty(target: string, revision: number) {
    const scoped = transactionalFiles(this.files, (remove) =>
      this.files.db.transactionSync(() => {
        if (this.directoryRevision(target) !== revision) throw staleVfs();
        return remove();
      }),
    );
    await scoped.rm(target);
  }

  async delete(target: string): Promise<void> {
    await this.files.rm(target, { recursive: true, force: true });
  }

  async move(source: string, destination: string): Promise<void> {
    await this.files.rm(destination, { recursive: true, force: true });
    await this.files.rename(source, destination);
  }
}

/** A folder whose entries live in another store than Po's table. */
export interface FileRoute {
  readonly root: string;
  readonly rows: WorkspaceRows;
}

/** Sends each routed folder and everything below it to its store, such as `/workspace`, and the rest to Po's table. */
export class RoutedFileStore implements FileStore {
  readonly id: string;
  private readonly transfers: TransferAdapter;

  constructor(
    private readonly po: DoFileStore,
    private readonly routes: readonly FileRoute[],
    storage: DoFileStorage = po.storage,
    armRecovery?: () => Promise<void>,
  ) {
    // The namespace stays the object's, so file ids recorded before the move still match.
    this.id = po.id;
    this.transfers = new TransferAdapter(storage, (key) => this.at(key).transfer, armRecovery);
  }

  private at(target: string): DoFileStore | WorkspaceRows {
    return this.routes.find((route) => target === route.root || target.startsWith(`${route.root}/`))?.rows ?? this.po;
  }

  isDurableObjectOwned(target: string): boolean {
    return this.at(target) === this.po;
  }

  inBundle(target: string): boolean {
    return this.po.inBundle(target);
  }

  maxFileBytes(target: string): number {
    return this.at(target).maxFileBytes();
  }

  get(target: string) {
    return this.at(target).get(target);
  }

  children(directory: string) {
    return this.at(directory).children(directory);
  }

  readonly writeSpaceStream: import('./spaceUpload').SpaceStreamWriter = async (target, body, options) => {
    const rows = this.at(target);
    if (!('writeSpaceStream' in rows) || !rows.writeSpaceStream) throw new Error('Space streaming unavailable');
    return rows.writeSpaceStream(target, body, options);
  };

  async openRange(row: FileRow, offset: number, length: number) {
    const store = this.at(row.path);
    if (!('openRange' in store) || !store.openRange) throw new Error('Range reads unavailable');
    return store.openRange(row, offset, length);
  }

  load(row: FileRow) {
    return this.at(row.path).load(row);
  }

  put(target: string, kind: FileRow['kind'], content: Uint8Array | null, onlyNew?: boolean) {
    return this.at(target).put(target, kind, content, onlyNew);
  }

  delete(target: string) {
    return this.at(target).delete(target);
  }

  /** Cross-store publication is always exclusive, even when a prior stat saw a destination. */
  async move(source: string, destination: string, onlyNew?: boolean): Promise<void> {
    if (this.at(source) === this.at(destination)) return this.at(source).move(source, destination, onlyNew);
    const from = this.at(source);
    const to = this.at(destination);
    if (
      (from === this.po && to instanceof ComputerFileStore) ||
      (from instanceof ComputerFileStore && to === this.po)
    ) {
      const revision = () =>
        from instanceof ComputerFileStore
          ? from.directoryRevision(source)
          : this.po.storage.sql
              .exec("SELECT file_rev FROM po_fs_entries WHERE path=? AND kind='directory'", source)
              .toArray()[0]?.file_rev;
      const pin = revision();
      if (typeof pin === 'number') {
        // Each file has its own recoverable publication. Never recursively delete a raced child.
        await to.put(destination, 'directory', null, true);
        for (const child of await from.children(source)) {
          if (revision() !== pin) throw staleVfs();
          await this.move(
            child.path,
            durableObjectPath.join(destination, durableObjectPath.basename(child.path)),
            true,
          );
        }
        if (from instanceof ComputerFileStore) return from.removeEmpty(source, pin);
        return this.po.storage.transactionSync(() => {
          if (revision() !== pin || this.po.children(source).length) throw staleVfs();
          return this.po.delete(source);
        });
      }
    }
    await this.transfers.move(source, destination);
  }

  recoverTransfers() {
    return this.transfers.recover();
  }

  watch(targets: readonly WatchTarget[], onChange: (change: FileChange) => void): FileWatcher {
    return this.po.watch(targets, onChange);
  }

  changed(...paths: string[]): void {
    this.po.changed(...paths);
  }

  createFileExclusiveUnderRoot(root: string, segments: readonly string[], bytes: Uint8Array) {
    const target = root === '/' ? `/${segments.join('/')}` : `${root}/${segments.join('/')}`;
    if (!this.isDurableObjectOwned(root) || !this.isDurableObjectOwned(target)) {
      return {
        ok: false as const,
        code: 'invalid' as const,
        message: 'Exclusive confined creation is only supported on Durable Object-owned paths.',
        at: target,
      };
    }
    return this.po.createFileExclusiveUnderRoot(root, segments, bytes);
  }
}

/** Scope the transaction hook to this call. Computer streams blobs in separate transactions,
 * then links them exclusively in a final transaction. Never patch the shared provider. */
function transactionalFiles(
  files: ComputerFiles,
  transactionSync: ComputerFiles['db']['transactionSync'],
): ComputerFiles {
  const db = new Proxy(files.db, {
    get(target, key) {
      if (key === 'transactionSync') return transactionSync;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return Object.create(files, { db: { value: db } });
}

function staleVfs() {
  return Object.assign(new Error('Stale VFS source'), { code: 'ESTALE' });
}

function computerTransfer(
  files: ComputerFiles,
  journal: VfsJournal,
  authority: string,
  ready: () => Promise<void>,
): TransferEndpoint {
  const { sql } = files.db;
  sql.exec(
    'CREATE TABLE IF NOT EXISTS po_vfs_transfers(path TEXT PRIMARY KEY, vfs_rev INTEGER NOT NULL, op_id TEXT NOT NULL) STRICT',
  );

  function check(key: string, owner: string) {
    if (owner !== authority || !key.startsWith(DO_WORKSPACE + '/') || durableObjectPath.resolve(key) !== key)
      throw new Error('Invalid VFS transfer target');
  }
  function source(op: TransferOp) {
    check(op.srcKey, op.srcAuthority);
    if (op.srcStoreKind !== 'computer_vfs' || !Number.isSafeInteger(op.srcMutationGen))
      throw new Error('Invalid VFS transfer pin');
    return journal.get(op.srcKey);
  }

  function* chunks(key: string, rev: number, size: number) {
    for (let idx = 0; size > 0; idx++) {
      const [row] = sql
        .exec(
          'SELECT b.bytes FROM po_vfs_journal j JOIN vfs_chunks c ON c.inode=j.inode JOIN vfs_blob_bytes b ON b.hash=c.hash WHERE j.path=? AND j.vfs_rev=? AND c.idx=?',
          key,
          rev,
          idx,
        )
        .toArray();
      if (!(row?.bytes instanceof ArrayBuffer) || row.bytes.byteLength !== Math.min(size, 524288))
        throw new Error('Incomplete or stale VFS source');
      size -= row.bytes.byteLength;
      yield new Uint8Array(row.bytes);
    }
  }

  function digest(key: string, rev: number, size: number) {
    const hash = createHash('sha256');
    for (const part of chunks(key, rev, size)) hash.update(part);
    return hash.digest('hex');
  }

  return {
    authority,
    async pin(key) {
      check(key, authority);
      await ready();
      const row = journal.get(key);
      if (!row || row.kind === 'deleted') return null;
      if (row.kind !== 'file') throw new Error('VFS transfer requires a regular file');
      return {
        srcStoreKind: 'computer_vfs',
        srcMutationGen: row.vfs_rev,
        srcVersion: null,
        srcEtag: null,
        srcSize: row.size,
        srcSha256: digest(key, row.vfs_rev, row.size),
      };
    },
    async openPinned(op) {
      const row = source(op);
      if (row?.kind !== 'file' || row.vfs_rev !== op.srcMutationGen) throw new Error('Stale VFS source');
      const parts = chunks(op.srcKey, row.vfs_rev, row.size);
      return new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const next = parts.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
        },
        { highWaterMark: 0 },
      );
    },
    async publishExclusive(op, stream) {
      check(op.dstKey, op.dstAuthority);
      await ready();
      if (op.srcSize > COMPUTER_MAX_FILE_BYTES) throw new Error('VFS transfer too large');
      const key = op.dstKey;
      let published = false;
      const scoped = transactionalFiles(files, (write) =>
        files.db.transactionSync(() => {
          if (journal.get(key)?.inode != null) throw new DestinationTaken({ target: key });
          if (journal.get(durableObjectPath.dirname(key))?.kind !== 'dir')
            throw new Error('Missing VFS destination parent');
          const result = write();
          const row = journal.get(key);
          if (row?.inode != null) {
            if (row.kind !== 'file' || row.size !== op.srcSize || digest(key, row.vfs_rev, row.size) !== op.srcSha256)
              throw new Error('Invalid VFS publication');
            sql.exec(
              'INSERT OR REPLACE INTO po_vfs_transfers(path,vfs_rev,op_id) VALUES (?,?,?)',
              key,
              row.vfs_rev,
              op.opId,
            );
            published = true;
          }
          return result;
        }),
      );
      try {
        await scoped.writeFile(key, stream, { exclusive: true });
      } catch (error) {
        if (error instanceof DestinationTaken || codeOf(error) === 'EEXIST') return false;
        throw error;
      }
      if (!published) throw new Error('Unverified VFS publication');
      return true;
    },
    async probe(op) {
      check(op.dstKey, op.dstAuthority);
      const row = journal.get(op.dstKey);
      if (row?.inode == null) return null;
      const [match] = sql
        .exec('SELECT op_id FROM po_vfs_transfers WHERE path=? AND vfs_rev=?', op.dstKey, row.vfs_rev)
        .toArray();
      return match ? { customMetadata: { opId: String(match.op_id) } } : {};
    },
    async deletePinned(op) {
      const stale = new Error('Replaced VFS source');
      const scoped = transactionalFiles(files, (remove) =>
        files.db.transactionSync(() => {
          const row = source(op);
          if (row?.kind !== 'file' || row.vfs_rev !== op.srcMutationGen) throw stale;
          return remove();
        }),
      );
      try {
        await scoped.rm(op.srcKey);
      } catch (error) {
        if (error !== stale) throw error;
      }
    },
  };
}
