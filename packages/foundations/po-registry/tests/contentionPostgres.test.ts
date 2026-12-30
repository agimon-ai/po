import { sanitizePluginDbPrefix, type DbConnection } from '@agimon-ai/po-contract/db';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { getTableName } from 'drizzle-orm';
import { describe, it, expect, vi } from 'vitest';

import models from '../generated/models.postgres';
import { createRegistryStore } from '../src/exports';
import { schema } from '../src/services/registry/schema.postgres';
import { postgresUrl, withPostgres } from './contentionDatabase';
import { host, request } from './contentionHost';

const ports = getTableName(schema.bind(sanitizePluginDbPrefix('@agimon-ai/po-registry')).ports);
async function leases(connection: DbConnection) {
  const db = await createTestPoDb(connection);
  db.admitModels('@agimon-ai/po-registry', models);
  return createRegistryStore(db, 'scope').leases;
}
function claim(dispatch: ReturnType<typeof host>, port: number) {
  return dispatch('port/claim', { ...request, resourceKey: String(port), port, claimToken: crypto.randomUUID() });
}

function rendezvous() {
  let arrived = 0;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    if (++arrived === 2) release();
    await ready;
  };
}

describe.skipIf(!postgresUrl)('real PostgreSQL registry contention', () => {
  it(
    'admits one port claimant and probes only after commit',
    () =>
      withPostgres(async (connection) => {
        const store = await leases(connection);
        const probe = vi.fn(async () => true);
        const bothInserting = rendezvous();
        const dispatch = host(
          {
            ...store,
            transaction: (fn) =>
              store.transaction((tx) =>
                fn({
                  ...tx,
                  putPort: async (row, previous) => {
                    await bothInserting();
                    return tx.putPort(row, previous);
                  },
                }),
              ),
          },
          () => 100,
          probe,
        );
        const results = await Promise.allSettled([claim(dispatch, 4000), claim(dispatch, 4000)]);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(results.find((result) => result.status === 'rejected')?.reason).toMatchObject({
          code: 'PO_REGISTRY_CONFLICT',
        });
        expect(probe).toHaveBeenCalledTimes(1);
      }),
    30000,
  );

  it(
    'locks selected lease rows and retries a real 40P01 deadlock',
    () =>
      withPostgres(async (connection) => {
        const { postgresSqlState } = await import('@agimon-ai/po-db-postgres');
        const store = await leases(connection);
        const dispatch = host(store, () => 100);
        await claim(dispatch, 4001);
        await claim(dispatch, 4002);
        let arrivals = 0;
        const bothLocked = rendezvous();
        const failures = [] as (string | undefined)[];
        const cross = (first: number, second: number) =>
          store.transaction(async (tx) => {
            await tx.getPort({ port: first });
            // Each SERIALIZABLE transaction pins a different pooled client until commit.
            arrivals++;
            await bothLocked();
            try {
              return await tx.getPort({ port: second });
            } catch (error) {
              failures.push(postgresSqlState(error));
              throw error;
            }
          });
        const rows = await Promise.all([cross(4001, 4002), cross(4002, 4001)]);
        expect(rows.map((row) => row?.port)).toEqual([4002, 4001]);
        expect(failures).toEqual(['40P01']);
        expect(arrivals).toBe(3);
      }),
    30000,
  );

  it.each([1, 3])(
    'replays writes after %i serialization conflicts without repeating OS effects',
    (conflicts) =>
      withPostgres(async (connection) => {
        await connection.exec('CREATE TABLE retries(n integer); INSERT INTO retries VALUES(0)');
        let attempts = 0;
        // After each speculative insert, change a snapshot-visible row from a second client.
        // PostgreSQL rejects the stale UPDATE with 40001 and rolls back the lease too.
        const contended: DbConnection = {
          ...connection,
          transaction: (fn) =>
            connection.transaction(async (tx) => {
              const value = await fn(tx);
              if ((await tx.get('SELECT 1 FROM ' + ports + ' LIMIT 1')) !== undefined) {
                attempts++;
                if (attempts <= conflicts) await connection.exec('UPDATE retries SET n=n+1');
                await tx.exec('UPDATE retries SET n=n+1');
              }
              return value;
            }),
        };
        const probe = vi.fn(async () => true);
        const pending = claim(
          host(await leases(contended), () => 100, probe),
          4003,
        );
        if (conflicts === 3) {
          await expect(pending).rejects.toMatchObject({ sqlState: '40001', attempts: 3 });
          expect(await connection.get('SELECT 1 FROM ' + ports)).toBeUndefined();
          expect(probe).not.toHaveBeenCalled();
        } else {
          await expect(pending).resolves.toMatchObject({ port: 4003 });
          expect(probe).toHaveBeenCalledTimes(1);
        }
        expect(attempts).toBe(Math.min(conflicts + 1, 3));
      }),
    30000,
  );
});
