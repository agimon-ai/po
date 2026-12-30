import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it, vi } from 'vitest';

import { selectStorageLayout, verifiedStorageIssuers } from '../src/composition/storageLayout';

describe('storage layout selection', () => {
  it('pins unmarked public databases to v1 across opens and refuses a conflicting marker', () => {
    const db = new DatabaseSync(':memory:');
    const sql = {
      exec(query: string) {
        const rows = db.prepare(query).all();
        return { toArray: () => rows };
      },
    } as unknown as SqlStorage;
    db.exec("CREATE TABLE legacy (value TEXT); INSERT INTO legacy VALUES ('saved')");
    expect(selectStorageLayout(sql)).toBe('v1');
    expect(selectStorageLayout(sql, 'v1')).toBe('v1');
    expect(db.prepare('SELECT layout FROM storage_layout').all()).toEqual([{ layout: 'v1' }]);
    expect(db.prepare('SELECT value FROM legacy').get()).toEqual({ value: 'saved' });
    db.exec("UPDATE storage_layout SET layout = 'v2'");
    expect(() => selectStorageLayout(sql)).toThrow('Storage layout mismatch');
    expect(db.prepare('SELECT layout FROM storage_layout').get()).toEqual({ layout: 'v2' });
    db.close();
  });

  it('hardwires hosted v2 without accessing legacy SQLite', () => {
    const exec = vi.fn();
    expect(selectStorageLayout({ exec } as unknown as SqlStorage, 'v2')).toBe('v2');
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('verified storage issuers', () => {
  const raw = 'https://PO.test:443/identity/';
  const origin = 'https://po.test';

  it('retains both historical v1 spellings without duplicating a canonical issuer', () => {
    expect(verifiedStorageIssuers('v1', raw, raw)).toEqual([raw, origin]);
    expect(verifiedStorageIssuers('v1', raw, origin)).toEqual([origin, raw]);
    expect(verifiedStorageIssuers('v1', origin, origin)).toEqual([origin]);
  });

  it('accepts only the configured origin in v2', () => {
    expect(verifiedStorageIssuers('v2', raw, origin)).toEqual([origin]);
    expect(() => verifiedStorageIssuers('v2', raw, raw)).toThrow('Storage issuer mismatch');
  });

  it.each(['v1', 'v2'] as const)('rejects untrusted spellings and invalid configuration in %s', (layout) => {
    for (const claimed of ['https://other.test', origin + '/other', origin + ':8443'])
      expect(() => verifiedStorageIssuers(layout, raw, claimed)).toThrow('Storage issuer mismatch');
    for (const configured of [undefined, 'bad', 'data:,x', 'https://user@po.test'])
      expect(() => verifiedStorageIssuers(layout, configured, origin)).toThrow();
  });
});
