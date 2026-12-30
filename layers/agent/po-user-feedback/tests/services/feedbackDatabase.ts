import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { onTestFinished } from 'vitest';

import bundles, { models } from '../../generated/migrations';

export async function database(
  file = ':memory:',
  counts?: { reads: number; decoded: number },
): Promise<
  ReturnType<typeof scopedNamespace> & Pick<Awaited<ReturnType<typeof createTestPoDb>>, 'connection' | 'close'>
> {
  const db = await createTestPoDb(file);
  onTestFinished(() => db.close());
  const [feedback] = bundles;
  const ns = db.namespace(feedback.prefix, { ownerPackage: feedback.ownerPackage });
  await ns.migrate(feedback.migrations, models);
  const scoped = scopedNamespace(ns);
  if (counts) {
    const transaction = db.connection.transaction.bind(db.connection);
    db.connection.transaction = (work) =>
      transaction((tx) =>
        work({
          ...tx,
          dialect: tx.dialect,
          dialectRuntime: tx.dialectRuntime,
          exec: tx.exec.bind(tx),
          run: tx.run.bind(tx),
          runCounted: tx.runCounted.bind(tx),
          get: tx.get.bind(tx),
          all: tx.all.bind(tx),
          allRows: async (sql, ...params) => {
            const rows = await tx.allRows(sql, ...params);
            counts.reads++;
            if (sql.includes('questions_json')) counts.decoded += rows.length;
            return rows;
          },
        }),
      );
  }
  return { ...scoped, connection: db.connection, close: db.close };
}
