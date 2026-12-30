import { DatabaseSync } from 'node:sqlite';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { expect, it } from 'vitest';

import { DurableObjectDatabase } from '../src/composition/durableObjectDatabase';
import { cloudRegistryOs, openCloudRegistries } from '../src/composition/registry';

it('never reports an unavailable OS probe as a dead process or a free port', async () => {
  for (const probe of Object.values(cloudRegistryOs)) {
    await expect(probe()).rejects.toMatchObject({ code: 'PO_OS_CAPABILITY_UNAVAILABLE' });
  }
});

it('migrates and reopens the object registry without savepoints or oversized statements', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const prefix = sanitizePluginDbPrefix('@agimon-ai/po-registry');
  const database = new DurableObjectDatabase({
    sql: {
      exec(query, ...args) {
        expect(args.length).toBeLessThan(100);
        expect(query).not.toMatch(/SAVEPOINT/i);
        const stmt = sqlite.prepare(query);
        const params = args.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value));
        const rows = stmt.all(...params).map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([name, value]) => {
              if (typeof value === 'bigint') throw new Error('Unexpected bigint');
              return [name, value instanceof Uint8Array ? new Uint8Array(value).buffer : value] as const;
            }),
          ),
        );
        const cursor = rows.values();
        return { next: () => cursor.next(), toArray: () => rows, raw: () => rows.map(Object.values) };
      },
    },
    async transaction(operation) {
      sqlite.exec('BEGIN');
      try {
        const result = await operation();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  });
  try {
    for (let i = 0; i < 2; i++) {
      const host = await openCloudRegistries(database, 'object');
      const scoped = host.forCaller(
        'test',
        () => true,
        () => {},
        { level: 'host' },
      );
      expect(await scoped.listProcesses()).toEqual([]);
      await expect(scoped.claimPort({ resourceKey: 'test', port: 12345 })).rejects.toMatchObject({
        code: 'PO_OS_CAPABILITY_UNAVAILABLE',
      });
    }
    expect(sqlite.prepare('SELECT version FROM ' + prefix + '_migrations').all()).toEqual([{ version: 1 }]);
    expect(sqlite.prepare('SELECT * FROM ' + prefix + '_ports').all()).toEqual([]);
    sqlite.exec('UPDATE ' + prefix + "_migrations_log SET checksum='bad'");
    await expect(openCloudRegistries(database, 'object')).rejects.toThrow();
  } finally {
    sqlite.close();
  }
});
