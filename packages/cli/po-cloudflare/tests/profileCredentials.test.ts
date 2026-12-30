import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it, vi } from 'vitest';

import {
  credentialVersion,
  credentialGrantCurrent,
  credentialIncarnation,
  readProfileCredentials,
  writeProfileCredentials,
} from '../src/composition/profileCredentials';
import { createVaultTable, vaultDelete, vaultPut } from '../src/composition/vaultStore';

function memorySql(): SqlStorage {
  const db = new DatabaseSync(':memory:');
  return {
    exec: (query: string, ...bindings: (string | number)[]) => {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    },
  } as unknown as SqlStorage;
}

describe('hosted credential reference storage', () => {
  it.each(['reference', 'incarnation'])(
    'fences %s revocation completed during the asynchronous version hash',
    async (kind) => {
      const sql = memorySql();
      createVaultTable(sql);
      const context = { sql, secret: '0123456789012345678901234567890123456789', org: 'org-a', assertActive() {} };
      await vaultPut(context, 'release', 'registry', 'disposable');
      readProfileCredentials(sql, 'org-a', '', 'writer', 'org');
      writeProfileCredentials(sql, 'org-a', '', 'writer', 0, []);
      const expected = {
        org: 'org-a',
        member: '',
        profile: 'writer',
        scope: 'org' as const,
        revision: 1,
        vaultMember: undefined,
        namespace: 'release',
        key: 'registry',
        incarnation: credentialIncarnation(sql, undefined, 'release', 'registry'),
      };
      expect(credentialGrantCurrent(sql, expected)).toBe(true);
      const original = crypto.subtle.digest.bind(crypto.subtle);
      let release!: () => void;
      const held = new Promise<void>((done) => {
        release = done;
      });
      const digest = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
        await held;
        return original(...args);
      });
      try {
        const hashing = credentialVersion(sql, undefined, 'release', 'registry');
        if (kind === 'reference') writeProfileCredentials(sql, 'org-a', '', 'writer', 1, []);
        else await vaultDelete(context, 'release', 'registry');
        release();
        await hashing;
        expect(credentialGrantCurrent(sql, expected)).toBe(false);
      } finally {
        digest.mockRestore();
      }
    },
  );
  it('uses scoped metadata-only compare-and-swap documents', () => {
    const sql = memorySql();
    const reference = {
      alias: 'TOKEN',
      owner: 'org' as const,
      namespace: 'release',
      key: 'registry',
      revision: 1,
      updatedAt: 123,
      version: 'a'.repeat(64),
      purpose: 'Publish',
      allowedOrigins: ['https://registry.example'],
    };
    expect(readProfileCredentials(sql, 'org-a', '', 'writer', 'org')).toEqual({ revision: 0, references: [] });
    expect(writeProfileCredentials(sql, 'org-a', '', 'writer', 0, [reference])).toBe(true);
    expect(writeProfileCredentials(sql, 'org-a', '', 'writer', 0, [])).toBe(false);
    expect(writeProfileCredentials(sql, 'org-a', '', 'writer', 1, [])).toBe(true);
    expect(readProfileCredentials(sql, 'org-a', '', 'writer', 'org')).toEqual({ revision: 2, references: [] });
    expect(readProfileCredentials(sql, 'org-a', 'member-a', 'writer', 'member').references).toEqual([]);
    expect(readProfileCredentials(sql, 'org-b', '', 'writer', 'org').references).toEqual([]);
  });
  it('pins random encrypted incarnations, including same-value delete and recreate at the same revision', async () => {
    const sql = memorySql();
    createVaultTable(sql);
    const context = { sql, secret: '0123456789012345678901234567890123456789', org: 'org-a', assertActive() {} };
    expect(await credentialVersion(sql, undefined, 'release', 'registry')).toBeUndefined();
    expect((await vaultPut(context, 'release', 'registry', 'disposable-value')).ok).toBe(true);
    const before = await credentialVersion(sql, undefined, 'release', 'registry');
    expect(before).toMatch(/^[a-f0-9]{64}$/);
    await vaultDelete(context, 'release', 'registry');
    await vaultPut(context, 'release', 'registry', 'disposable-value');
    expect(await credentialVersion(sql, undefined, 'release', 'registry')).not.toBe(before);
    await vaultPut({ ...context, member: 'a' }, 'release', 'registry', 'disposable-value');
    expect(await credentialVersion(sql, 'a', 'release', 'registry')).not.toBe(before);
    expect(await credentialVersion(sql, 'b', 'release', 'registry')).toBeUndefined();
  });
});
