import type { DoFileStorage } from './doFileSystem';

export type VfsEntry = {
  path: string;
  vfs_rev: number;
  dirty: number;
  inode: number | null;
  kind: 'file' | 'dir' | 'symlink' | 'deleted';
  size: number;
  mode: number;
  mtime: number;
  link_target: string | null;
};

export type VfsBackup = Pick<VfsEntry, 'path' | 'inode' | 'vfs_rev'> & {
  object_key: string;
  version: string;
  sha256: string;
};

const entries = `SELECT j.path, j.vfs_rev, j.dirty, j.inode, coalesce(n.type,'deleted') AS kind,
  coalesce(n.size,0) AS size, coalesce(n.mode,0) AS mode, coalesce(n.mtime,0) AS mtime, n.link_target
  FROM po_vfs_journal j LEFT JOIN vfs_nodes n ON n.inode=j.inode`;

// Computer 0.10.0: inode 1 is /. A rename unlinks and relinks just the top dirent.
// Walk only that subtree, including any files with additional links elsewhere.
function recordTree(seed: string, deleted = false) {
  return `INSERT OR REPLACE INTO po_vfs_journal(path,inode)
    WITH RECURSIVE tree(path,inode) AS (
      ${seed}
      UNION ALL
      SELECT tree.path || '/' || d.name, d.child_inode FROM tree JOIN vfs_dirents d ON d.parent_inode=tree.inode
    ) SELECT path, ${deleted ? 'NULL' : 'inode'} FROM tree`;
}

function dirent(row: 'OLD' | 'NEW') {
  return recordTree(
    `SELECT '/workspace', ${row}.child_inode WHERE ${row}.parent_inode=1 AND ${row}.name='workspace'
    UNION ALL SELECT path || '/' || ${row}.name, ${row}.child_inode FROM po_vfs_journal WHERE inode=${row}.parent_inode`,
    row === 'OLD',
  );
}

/** Install after Workspace initializes its schema, before exposing either provider handle. */
export class VfsJournal {
  constructor(private readonly storage: DoFileStorage) {
    const { sql } = storage;
    storage.transactionSync(() => {
      // REPLACE allocates a fresh committed revision even for identical bytes or recycled paths.
      sql.exec(`CREATE TABLE IF NOT EXISTS po_vfs_journal (
        vfs_rev INTEGER PRIMARY KEY AUTOINCREMENT CHECK(vfs_rev<=9007199254740991),
        path TEXT NOT NULL UNIQUE, inode INTEGER, dirty INTEGER NOT NULL DEFAULT 1)`);
      sql.exec('CREATE INDEX IF NOT EXISTS po_vfs_inode ON po_vfs_journal(inode)');
      sql.exec('CREATE INDEX IF NOT EXISTS po_vfs_pending ON po_vfs_journal(dirty,vfs_rev)');
      sql.exec(`CREATE TRIGGER IF NOT EXISTS po_vfs_link AFTER INSERT ON vfs_dirents BEGIN ${dirent('NEW')}; END`);
      sql.exec(`CREATE TRIGGER IF NOT EXISTS po_vfs_unlink BEFORE DELETE ON vfs_dirents BEGIN ${dirent('OLD')}; END`);
      sql.exec(
        `CREATE TRIGGER IF NOT EXISTS po_vfs_move AFTER UPDATE ON vfs_dirents BEGIN ${dirent('OLD')}; ${dirent('NEW')}; END`,
      );
      for (const [name, event, inode] of [
        ['metadata', 'UPDATE ON vfs_nodes', 'NEW.inode'],
        ['write', 'INSERT ON vfs_chunks', 'NEW.inode'],
        ['overwrite', 'UPDATE ON vfs_chunks', 'NEW.inode'],
        ['truncate', 'DELETE ON vfs_chunks', 'OLD.inode'],
      ]) {
        sql.exec(`CREATE TRIGGER IF NOT EXISTS po_vfs_${name} AFTER ${event} BEGIN
          INSERT OR REPLACE INTO po_vfs_journal(path,inode)
          SELECT path,inode FROM po_vfs_journal WHERE inode=${inode}; END`);
      }
      if (!sql.exec('SELECT 1 FROM po_vfs_journal LIMIT 1').toArray().length) {
        sql.exec(
          recordTree("SELECT '/workspace', child_inode FROM vfs_dirents WHERE parent_inode=1 AND name='workspace'"),
        );
      }
    });
  }

  get(path: string) {
    return this.storage.sql.exec(entries + ' WHERE j.path=?', path).toArray()[0] as VfsEntry | undefined;
  }

  pending(limit = 100) {
    return this.storage.sql
      .exec(entries + ' WHERE j.dirty=1 ORDER BY j.vfs_rev LIMIT ?', limit)
      .toArray() as VfsEntry[];
  }

  hasDirty() {
    return this.storage.sql.exec('SELECT 1 FROM po_vfs_journal WHERE dirty=1 LIMIT 1').toArray().length > 0;
  }

  // Only the retained journal and verified manifest survive loss of the provider tables.
  manifest() {
    if (this.hasDirty()) throw new Error('Dirty workspace cannot be evicted');
    const rows = this.storage.sql
      .exec(
        `SELECT j.path,j.inode,j.vfs_rev,b.object_key,b.version,b.sha256 FROM po_vfs_journal j
       LEFT JOIN po_vfs_backups b ON b.path=j.path AND b.vfs_rev=j.vfs_rev ORDER BY j.path`,
      )
      .toArray() as VfsBackup[];
    if (
      rows[0]?.path !== '/workspace' ||
      rows.some((row) => !row.object_key || !row.version || !/^[a-f0-9]{64}$/.test(row.sha256)) ||
      this.storage.sql
        .exec('SELECT 1 FROM po_vfs_backups b LEFT JOIN po_vfs_journal j ON j.path=b.path WHERE j.path IS NULL LIMIT 1')
        .toArray().length
    )
      throw new Error('Missing verified workspace backup');
    return rows;
  }

  // A missing journal entry cannot be treated as a clean path. Match the complete
  // live namespace, not just those rows which happen to have backup records.
  assertLiveTree(rows: VfsBackup[]) {
    const live = rows.filter((row) => row.inode !== null);
    const tree = this.storage.sql
      .exec(
        'WITH RECURSIVE tree(path,inode) AS (' +
          "SELECT '/workspace',child_inode FROM vfs_dirents WHERE parent_inode=1 AND name='workspace' " +
          "UNION ALL SELECT tree.path || '/' || d.name,d.child_inode FROM tree JOIN vfs_dirents d ON d.parent_inode=tree.inode) " +
          'SELECT tree.path,tree.inode FROM tree JOIN vfs_nodes n ON n.inode=tree.inode ORDER BY tree.path',
      )
      .toArray();
    if (
      !tree.length ||
      tree.length !== live.length ||
      tree.some((row, i) => row.path !== live[i].path || row.inode !== live[i].inode)
    )
      throw new Error('Incomplete live workspace journal');
  }

  markClean(path: string, rev: number) {
    return (
      this.storage.sql
        .exec('UPDATE po_vfs_journal SET dirty=0 WHERE path=? AND vfs_rev=? AND dirty=1 RETURNING vfs_rev', path, rev)
        .toArray().length === 1
    );
  }
}
