import { createHash } from 'virtual:po-worker-crypto';

import type { DoFileStorage } from './doFileSystem';
import { hostedSessionKeys } from './r2Keys';
import { VfsJournal, type VfsBackup, type VfsEntry } from './vfsJournal';

type Header = { path: string; kind: VfsEntry['kind']; mode: number; mtime: number; link: string | null; size: number };

export interface VfsScope {
  org: string;
  workspace: string;
  session: string;
}

/** Immutable revision objects: an abandoned PUT cannot overwrite a newer snapshot. */
export class VfsSync {
  readonly journal: VfsJournal;
  readonly #prefix: string;
  constructor(
    readonly storage: DoFileStorage,
    private readonly bucket: R2Bucket,
    readonly scope: VfsScope,
  ) {
    this.journal = new VfsJournal(storage);
    const { org, workspace, session } = scope;
    this.#prefix = hostedSessionKeys(org, workspace, session).artifacts.slice(0, -'artifacts/'.length) + 'vfs/';
    storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS po_vfs_backups(path TEXT PRIMARY KEY, vfs_rev INTEGER NOT NULL, object_key TEXT NOT NULL, sha256 TEXT NOT NULL, version TEXT NOT NULL) STRICT',
    );
  }

  /** Read provider chunks without following symlinks or buffering the file. */
  *#parts(row: VfsEntry) {
    if (row.kind !== 'file') return;
    let remaining = row.size;
    for (let index = 0; remaining > 0; index++) {
      const [part] = this.storage.sql
        .exec(
          'SELECT b.bytes FROM vfs_chunks c JOIN vfs_blob_bytes b ON b.hash=c.hash WHERE c.inode=? AND c.idx=?',
          row.inode,
          index,
        )
        .toArray();
      if (!(part?.bytes instanceof ArrayBuffer) || part.bytes.byteLength !== Math.min(remaining, 524288))
        throw new Error('Incomplete VFS source');
      remaining -= part.bytes.byteLength;
      yield new Uint8Array(part.bytes);
    }
  }

  async #backup(row: VfsEntry) {
    const { org, workspace, session } = this.scope;
    const key = this.#prefix + row.vfs_rev + '/' + crypto.randomUUID();
    const header = new TextEncoder().encode(
      JSON.stringify({
        path: row.path,
        kind: row.kind,
        mode: row.mode,
        mtime: row.mtime,
        link: row.link_target,
        size: row.size,
      }) + '\n',
    );
    const expected = createHash('sha256').update(header);
    for (const part of this.#parts(row)) expected.update(part);
    const sha256 = expected.digest('hex');
    const length = header.byteLength + (row.kind === 'file' ? row.size : 0);
    const stream = new FixedLengthStream(length);
    const writer = stream.writable.getWriter();
    const upload = this.bucket.put(key, stream.readable, {
      sha256,
      customMetadata: {
        orgId: org,
        workspaceId: workspace,
        sessionId: session,
        ledgerScope: 'session',
        opId: crypto.randomUUID(),
        mutationGen: String(row.vfs_rev),
        sha256,
      },
    });
    const pump = async () => {
      await writer.write(header);
      for (const part of this.#parts(row)) await writer.write(part);
      await writer.close();
    };
    try {
      const [written] = await Promise.all([upload, pump()]);
      if (!written || written.size !== length) throw new Error('Incomplete VFS backup');
      const head = await this.bucket.head(key);
      if (
        !head ||
        head.version !== written.version ||
        head.size !== length ||
        head.customMetadata?.sha256 !== sha256 ||
        head.checksums.sha256?.byteLength !== 32 ||
        new Uint8Array(head.checksums.sha256).some((byte, i) => byte !== parseInt(sha256.slice(2 * i, 2 * i + 2), 16))
      )
        throw new Error('Unverified VFS backup');
      this.storage.transactionSync(() => {
        if (!this.journal.markClean(row.path, row.vfs_rev)) return;
        this.storage.sql.exec(
          'INSERT OR REPLACE INTO po_vfs_backups(path,vfs_rev,object_key,sha256,version) VALUES (?,?,?,?,?)',
          row.path,
          row.vfs_rev,
          key,
          sha256,
          head.version,
        );
      });
    } catch (error) {
      await Promise.allSettled([writer.abort(error), upload]);
      throw error;
    }
  }

  #snapshot() {
    const rows = this.journal.manifest();
    for (const row of rows) {
      const prefix = this.#prefix + row.vfs_rev;
      if (row.object_key !== prefix && !row.object_key.startsWith(prefix + '/')) throw new Error('Wrong VFS scope');
    }
    return rows;
  }

  assertClean() {
    this.withCleanWorkspace();
  }

  /** A synchronous refusal fence, not permission to discard provider data. */
  withCleanWorkspace(check?: () => undefined) {
    this.storage.transactionSync(() => {
      const snapshot = () => {
        const rows = this.#snapshot();
        this.journal.assertLiveTree(rows);
        return rows;
      };
      const before = snapshot();
      if (!check) return;
      if (check() !== undefined || JSON.stringify(before) !== JSON.stringify(snapshot()))
        throw new Error('Workspace changed during durability check');
    });
  }

  /** Offline only, before opening provider handles. Never replace even a clean existing tree.
   * Stage content-addressed blobs like Computer's streaming writer. Publish all links in
   * one transaction only after verifying every object, including tombstones. */
  async restore() {
    const { sql } = this.storage;
    const snapshot = () => {
      if (sql.exec("SELECT 1 FROM vfs_dirents WHERE parent_inode=1 AND name='workspace'").toArray().length)
        throw new Error('Workspace already exists');
      return this.#snapshot();
    };
    const rows = snapshot();
    const entries: { row: VfsBackup; header: Header; chunks: ArrayBuffer[] }[] = [];
    for (const row of rows) entries.push(await this.#read(row));
    this.storage.transactionSync(() => {
      if (JSON.stringify(rows) !== JSON.stringify(snapshot())) throw new Error('Workspace changed during restore');
      const dirs = new Map([['', 1]]);
      const links = new Map<number, number>();
      const [revision] = sql.exec("UPDATE vfs_meta SET v=v+1 WHERE k='rev' RETURNING v").toArray();
      for (const { row, header, chunks } of entries) {
        if (row.inode === null) continue;
        const split = row.path.lastIndexOf('/');
        const parent = dirs.get(row.path.slice(0, split));
        const name = row.path.slice(split + 1);
        if (
          !parent ||
          !name ||
          name === '.' ||
          name === '..' ||
          (parent === 1 && (name !== 'workspace' || header.kind !== 'dir'))
        )
          throw new Error('Invalid workspace tree');
        let inode = links.get(row.inode);
        if (!inode) {
          const [node] = sql
            .exec(
              'INSERT INTO vfs_nodes(type,mode,mtime,rev,size,link_target) VALUES(?,?,?,?,?,?) RETURNING inode',
              header.kind,
              header.mode,
              header.mtime,
              revision.v as number,
              header.size,
              header.link,
            )
            .toArray();
          inode = node.inode as number;
          if (header.kind === 'dir') dirs.set(row.path, inode);
          if (header.kind === 'file') links.set(row.inode, inode);
          for (const [index, chunk] of chunks.entries()) {
            if (
              !sql
                .exec(
                  'INSERT INTO vfs_chunks(inode,idx,hash,size) SELECT ?,?,hash,length(bytes) FROM vfs_blob_bytes WHERE hash=? RETURNING idx',
                  inode,
                  index,
                  chunk,
                )
                .toArray().length
            )
              throw new Error('Missing staged VFS blob');
          }
        }
        sql.exec('INSERT INTO vfs_dirents(parent_inode,name,child_inode) VALUES(?,?,?)', parent, name, inode);
      }
    });
  }

  async #read(row: VfsBackup) {
    const object = await this.bucket.get(row.object_key);
    if (!object || object.version !== row.version) {
      await object?.body.cancel();
      throw new Error('Missing VFS revision');
    }
    const digest = createHash('sha256');
    const chunks: ArrayBuffer[] = [];
    const buffer = new Uint8Array(524288);
    let used = 0;
    let size = 0;
    let header: Header | undefined;
    const stage = () => {
      const bytes = buffer.slice(0, used);
      const hash = new Uint8Array(createHash('sha256').update(bytes).digest()).buffer;
      this.storage.transactionSync(() => {
        const { sql } = this.storage;
        sql.exec(
          'INSERT INTO vfs_blobs(hash,size,last_seen) VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET last_seen=excluded.last_seen',
          hash,
          used,
          Date.now(),
        );
        sql.exec(
          'INSERT INTO vfs_blob_bytes(hash,bytes) VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET bytes=excluded.bytes',
          hash,
          bytes.buffer,
        );
      });
      chunks.push(hash);
      size += used;
      used = 0;
    };
    const reader = object.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        digest.update(value);
        let offset = 0;
        if (!header) {
          const end = value.indexOf(10);
          const part = end < 0 ? value : value.subarray(0, end);
          if (used + part.length > buffer.length) throw new Error('Oversized VFS header');
          buffer.set(part, used);
          used += part.length;
          if (end < 0) continue;
          header = JSON.parse(new TextDecoder().decode(buffer.subarray(0, used)));
          used = 0;
          offset = end + 1;
        }
        while (offset < value.length) {
          const length = Math.min(buffer.length - used, value.length - offset);
          buffer.set(value.subarray(offset, offset + length), used);
          used += length;
          offset += length;
          if (used === buffer.length) stage();
        }
      }
    } finally {
      await reader.cancel();
    }
    if (used) stage();
    if (
      !header ||
      header.path !== row.path ||
      (row.inode === null) !== (header.kind === 'deleted') ||
      size !== (header.kind === 'file' ? header.size : 0) ||
      digest.digest('hex') !== row.sha256
    )
      throw new Error('Corrupt VFS backup');
    return { row, header, chunks };
  }

  async flush(limit = 8) {
    for (const row of this.journal.pending(limit)) await this.#backup(row);
    return !this.journal.hasDirty();
  }
}
