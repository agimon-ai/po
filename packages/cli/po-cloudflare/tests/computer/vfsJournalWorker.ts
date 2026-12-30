/// <reference types="@cloudflare/workers-types" />

import { Workspace } from '@cloudflare/computer';
import { DurableObject } from 'cloudflare:workers';

import { ComputerFileStore } from '../../src/composition/computerFileStore';
import { VfsJournal } from '../../src/composition/vfsJournal';
import { VfsSync } from '../../src/composition/vfsSync';

export class JournalTest extends DurableObject<{ BACKUP: R2Bucket }> {
  async fetch(request: Request) {
    const { storage } = this.ctx;
    const { fs } = new Workspace({ storage });
    const old = '/workspace/src/a';
    const path = '/workspace/dst/a';
    if (new URL(request.url).pathname === '/abort') {
      await fs.writeFile(path, 'committed before abort');
      await storage.sync();
      this.ctx.abort('test abrupt termination');
      throw new Error('abort returned');
    }
    if (new URL(request.url).pathname === '/recover') {
      const journal = new VfsJournal(storage);
      const pending = journal.pending();
      const sync = new VfsSync(storage, this.env.BACKUP, { org: 'one', workspace: 'ws', session: 's' });
      let refused = false;
      try {
        ComputerFileStore.requireDurability(sync);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('Dirty workspace')) throw error;
        refused = true;
      }
      if (!refused) throw new Error('Dirty workspace admitted');
      if (!(await sync.flush())) throw new Error('VFS sync incomplete');
      ComputerFileStore.requireDurability(sync);
      const dirty = journal.hasDirty();
      const { sql } = storage;
      const original = journal.get(path)!;
      try {
        ComputerFileStore.requireDurability(sync, () => {
          sql.exec('DELETE FROM vfs_chunks WHERE inode=?', original.inode);
        });
        throw new Error('Concurrent mutation admitted');
      } catch (error) {
        if (!(error instanceof Error && error.message.includes('Dirty workspace'))) throw error;
      }
      if (
        journal.get(path)?.vfs_rev !== original.vfs_rev ||
        (await fs.readFile(path, 'utf8')) !== 'committed before abort'
      )
        throw new Error('Dirty check did not roll back');
      try {
        ComputerFileStore.requireDurability(sync, () => {
          sql.exec('DELETE FROM po_vfs_backups WHERE path=?', path);
        });
        throw new Error('Missing manifest admitted');
      } catch (error) {
        if (!(error instanceof Error && error.message.includes('Missing verified workspace backup'))) throw error;
      }
      ComputerFileStore.requireDurability(sync);
      await fs.mkdir('/workspace/empty');
      await fs.symlink('dst/a', '/workspace/link');
      const binary = new Uint8Array(524289).fill(123);
      binary[524288] = 42;
      await fs.writeFile('/workspace/data', binary, { mode: 0o700 });
      const data = journal.get('/workspace/data')!;
      sql.exec(
        "INSERT INTO vfs_dirents(parent_inode,name,child_inode) VALUES(?,'alias',?)",
        journal.get('/workspace')!.inode,
        data.inode,
      );
      if (!(await sync.flush())) throw new Error('Extra entries not synced');
      const refuse = async (reason: string) => {
        try {
          await sync.restore();
        } catch (error) {
          if (error instanceof Error && error.message.includes(reason)) return;
          throw error;
        }
        throw new Error('Unsafe restore admitted');
      };
      await refuse('already exists');
      // Simulate total loss of provider contents, retaining only journal and manifest.
      storage.transactionSync(() => {
        sql.exec('CREATE TABLE retained AS SELECT path,inode,vfs_rev,dirty FROM po_vfs_journal');
        sql.exec('DELETE FROM vfs_dirents');
        sql.exec('DELETE FROM vfs_chunks');
        sql.exec('DELETE FROM vfs_nodes WHERE inode<>1');
        sql.exec('DELETE FROM vfs_blobs');
        sql.exec('DELETE FROM po_vfs_journal');
        sql.exec('INSERT INTO po_vfs_journal(path,inode,vfs_rev,dirty) SELECT path,inode,vfs_rev,dirty FROM retained');
        sql.exec('DROP TABLE retained');
      });
      const last = journal.manifest().at(-1)!;
      sql.exec("UPDATE po_vfs_backups SET version='wrong' WHERE path=?", last.path);
      await refuse('Missing VFS revision');
      sql.exec('UPDATE po_vfs_backups SET version=?,sha256=? WHERE path=?', last.version, '0'.repeat(64), last.path);
      await refuse('Corrupt VFS backup');
      if (sql.exec('SELECT 1 FROM vfs_dirents').toArray().length) throw new Error('Partial restore');
      sql.exec('UPDATE po_vfs_backups SET sha256=? WHERE path=?', last.sha256, last.path);
      // Race a new dirty revision against streaming, after the initial clean snapshot.
      const raced = refuse('Dirty workspace');
      sql.exec('UPDATE po_vfs_journal SET dirty=1 WHERE path=?', last.path);
      await raced;
      if (sql.exec('SELECT 1 FROM vfs_dirents').toArray().length) throw new Error('Raced restore published');
      sql.exec('UPDATE po_vfs_journal SET dirty=0 WHERE path=?', last.path);
      await sync.restore();
      const recovered = new Workspace({ storage }).fs;
      const restored = await new Response(await recovered.readFile(path)).text();
      const bytes = new Uint8Array(await new Response(await recovered.readFile('/workspace/alias')).arrayBuffer());
      if (bytes.length !== binary.length || bytes.some((value, index) => value !== binary[index]))
        throw new Error('Incorrect binary data');
      const file = journal.get('/workspace/data')!;
      return Response.json({
        restored,
        pending,
        dirty,
        next: journal.get(path),
        mode: file.mode,
        sameTime: file.mtime === data.mtime,
        hardLink: file.inode === journal.get('/workspace/alias')?.inode,
        link: await recovered.readlink('/workspace/link'),
        empty: await recovered.readdir('/workspace/empty'),
        deleted: journal.get(old)?.kind,
        root: (await recovered.readdir('/workspace')).map((entry) => entry.name),
      });
    }
    await fs.mkdir('/workspace/src', { recursive: true });
    await fs.writeFile(old, 'hello');
    const journal = new VfsJournal(storage);
    const seed = journal.pending();
    const initial = new VfsSync(storage, this.env.BACKUP, { org: 'one', workspace: 'ws', session: 's' });
    if (!(await initial.flush())) throw new Error('Initial sync incomplete');
    // Second handle bypasses all application-level methods and caches.
    const direct = new Workspace({ storage }).fs;
    await direct.writeFile(old, 'hello');
    const written = journal.get(old);
    await direct.rename('/workspace/src', '/workspace/dst');
    const moved = journal.get(path);
    await direct.rm(path);
    const deleted = journal.get(path);
    await direct.writeFile(path, 'hello');
    const reopened = new VfsJournal(storage);
    const stale = reopened.markClean(path, moved!.vfs_rev);
    const recreated = reopened.get(path);
    try {
      storage.transactionSync(() => {
        storage.sql.exec('DELETE FROM vfs_chunks WHERE inode=?', recreated!.inode);
        if (journal.get(path)?.vfs_rev === recreated!.vfs_rev) throw new Error('untracked chunk');
        throw new Error('rollback');
      });
    } catch (error) {
      if (!(error instanceof Error && error.message === 'rollback')) throw error;
    }
    return Response.json({
      seed,
      written,
      moved,
      deleted,
      stale,
      recreated,
      pending: reopened.pending(),
      dirty: reopened.hasDirty(),
    });
  }
}
export const journalWorker = {
  async fetch(request: Request, env: { TEST: DurableObjectNamespace<JournalTest> }) {
    try {
      return await env.TEST.getByName('test').fetch(request);
    } catch (error) {
      if (error instanceof Error && error.message.includes('test abrupt termination')) return new Response('aborted');
      throw error;
    }
  },
};

export { journalWorker as default };
