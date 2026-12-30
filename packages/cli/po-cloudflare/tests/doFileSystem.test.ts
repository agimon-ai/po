import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { describe, expect, it } from 'vitest';

import { fileFixture as fixture } from './support/fileFixture';

describe('DO SQLite file storage', () => {
  it('edits in one statement and retries stale revisions without double-counting bytes', async () => {
    const { files, storage, database } = fixture();
    try {
      const fs = files.view();
      const write = (text: string) => fs.writeFile('a', text, BACKGROUND_CONTEXT);
      expect((await write('original')).ok).toBe(true);
      const exec = storage.sql.exec.bind(storage.sql);
      let statements = 0;
      storage.sql.exec = (query, ...bindings) => {
        statements++;
        return exec(query, ...bindings);
      };
      expect((await write('text')).ok).toBe(true);
      expect(statements).toBe(1);
      const state = () =>
        database
          .prepare(
            "SELECT file_rev,next_file_rev,inline_bytes_total FROM po_fs_entries,po_fs_meta WHERE path='/workspace/a'",
          )
          .get();
      const revision = Number(state()?.file_rev);
      expect(state()).toMatchObject({ next_file_rev: revision + 1, inline_bytes_total: 4 });
      database.exec('UPDATE po_fs_meta SET next_file_rev = 8000000000000000');
      expect((await write('')).ok).toBe(true);
      expect(state()).toEqual({ file_rev: 8000000000000000, next_file_rev: 8000000000000001, inline_bytes_total: 0 });
      expect(files.get('/workspace/a')?.content).toHaveLength(0);
    } finally {
      database.close();
    }
  });

  it('accounts for replacement, Unicode subtree moves, rollback, exclusive creation and prefix neighbors', async () => {
    const { files, database } = fixture();
    try {
      const total = () => database.prepare('SELECT inline_bytes_total FROM po_fs_meta').get()?.inline_bytes_total;
      const rev = () =>
        Number(database.prepare("SELECT file_rev FROM po_fs_entries WHERE path='/workspace/🌱/d/a'").get()?.file_rev);
      await files.createFileExclusiveUnderRoot('/workspace', ['🌱', 'd', 'a'], new Uint8Array(5));
      const first = rev();
      const before = database.prepare('SELECT * FROM po_fs_meta').get();
      expect(
        await files.createFileExclusiveUnderRoot(
          '/workspace',
          ['rollback', 'large'],
          new Uint8Array(files.maxFileBytes() + 1),
        ),
      ).toMatchObject({ ok: false, code: 'invalid' });
      expect(files.get('/workspace/rollback')).toBeUndefined();
      expect(database.prepare('SELECT * FROM po_fs_meta').get()).toEqual(before);
      await files.put('/workspace/🌱/d/a', 'file', new Uint8Array(2));
      expect(rev()).toBeGreaterThan(first);
      await files.put('/workspace/🌱0', 'file', new Uint8Array(1));
      await files.put('/workspace0', 'file', new Uint8Array(6));
      await files.createFileExclusiveUnderRoot('/workspace', ['to', 'old'], new Uint8Array(4));
      expect(total()).toBe(13);
      expect(() => files.move('/workspace/🌱', '/workspace/to', true)).toThrow('already exists');
      expect(total()).toBe(13);
      await files.move('/workspace/🌱', '/workspace/to');
      expect(total()).toBe(9);
      expect(files.children('/workspace/to/d').map((row) => row.path)).toEqual(['/workspace/to/d/a']);
      expect(files.children('/workspace').map((row) => row.path)).toEqual(['/workspace/to', '/workspace/🌱0']);
      await files.delete('/workspace/to');
      expect(total()).toBe(7);
      await files.delete('/workspace');
      expect(total()).toBe(6);
    } finally {
      database.close();
    }
  });
});
