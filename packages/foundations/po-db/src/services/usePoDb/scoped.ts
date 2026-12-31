import {
  assertSavepoints,
  type DbConnection,
  type DbDialectModel,
  type DbExecutor,
  sanitizePluginDbPrefix,
  withSavepoint,
} from '@agimon-ai/po-contract/db';

import type { AnyDbModelDescriptor } from '../dbModel';
import type { PoDb, PoDbNamespace } from '../poDb/type';
import { admittedModel, bindTables, dialectRuntime, type ModelQuery, portableQuery } from './query';

/** The namespace's admitted models by logical name. */
export type ScopedModels = Readonly<Record<string, DbDialectModel>>;

/** Tables already built for one namespace. Its prefix and dialect never change, so they are built once. */
type BoundModels = Map<string, ReturnType<typeof bindTables>>;

/** A transaction's Drizzle session must never re-enter the shared connection. */
function pinned(tx: DbExecutor, capabilities: DbConnection['capabilities']): DbConnection {
  return {
    dialect: tx.dialect,
    ...(tx.dialectRuntime && { dialectRuntime: tx.dialectRuntime }),
    capabilities,
    exec: tx.exec.bind(tx),
    run: tx.run.bind(tx),
    runCounted: tx.runCounted.bind(tx),
    get: tx.get.bind(tx),
    all: tx.all.bind(tx),
    getRow: tx.getRow?.bind(tx),
    allRows: tx.allRows.bind(tx),
    close: async () => {},
    transaction(callback) {
      assertSavepoints(capabilities);
      return withSavepoint(
        (sql) => tx.exec(sql),
        'po_scoped',
        () => callback(tx),
      );
    },
  };
}

export interface ScopedPoDbTransaction {
  readonly prefix: string;
  readonly dialect: DbConnection['dialect'];
  /** Queries one of this package's models by name. The type argument is its type-only descriptor. */
  query<M extends AnyDbModelDescriptor = never>(name: M['name']): ModelQuery<M>;
}

function scopedTransaction(
  connection: DbConnection,
  prefix: string,
  models: ScopedModels,
  bound: BoundModels,
): ScopedPoDbTransaction {
  function tables(name: string) {
    const built = bound.get(name);
    if (built) return built;
    const next = bindTables(dialectRuntime(connection), prefix, admittedModel(models, name, prefix));
    bound.set(name, next);
    return next;
  }
  return {
    prefix,
    dialect: connection.dialect,
    query: (name: string) => portableQuery(connection, tables(name)) as never,
  };
}
export type ScopedPoDbSessionHook = (sessionId: string, tx: ScopedPoDbTransaction) => Promise<void>;
// A retirement proof is valid only while this host is running the admitted catalog transaction.
const catalogTransactions = new WeakMap<ScopedPoDbTransaction, { connection: DbConnection; tx: DbExecutor }>();
export interface ScopedPoDbNamespace extends ScopedPoDbTransaction {
  /** Process-local state shared by mounts of this namespace on one database. */
  sharedState<T>(key: string, init: () => T): T;
  /** Register one final transaction while admitted. Withdrawal and database shutdown share its completion. */
  onClose?(callback: (tx: ScopedPoDbTransaction) => Promise<void>): () => Promise<void>;
  verifyVaultRetirement?(catalog: ScopedPoDbTransaction, environmentId: string): Promise<boolean>;
  transaction<T>(callback: (tx: ScopedPoDbTransaction) => Promise<T>): Promise<T>;
  onSessionRemoved(hook: ScopedPoDbSessionHook): Promise<() => void>;
}

export function scopedNamespace(
  namespace: PoDbNamespace,
  db?: PoDb,
  models: ScopedModels = namespace.models,
): ScopedPoDbNamespace {
  const bound: BoundModels = new Map();
  const { connection, prefix } = namespace;
  const scoped = (tx: DbExecutor) => scopedTransaction(pinned(tx, connection.capabilities), prefix, models, bound);
  const catalog = prefix === sanitizePluginDbPrefix('@agimon-ai/po-environment');
  const vault = prefix === sanitizePluginDbPrefix('@agimon-ai/po-vault');
  return {
    ...scopedTransaction(connection, prefix, models, bound),
    sharedState: db
      ? (key, init) => db.sharedState(JSON.stringify([prefix, key]), init)
      : namespace.sharedState.bind(namespace),
    ...(vault
      ? {
          async verifyVaultRetirement(token: ScopedPoDbTransaction, environmentId: string) {
            const active = catalogTransactions.get(token);
            if (!active || active.connection !== connection) return false;
            const key = '@' + environmentId + ':';
            const used = await active.tx.get(
              `SELECT 1 FROM ${prefix}_meta WHERE name = 'shared' UNION ALL SELECT 1 FROM ${prefix}_entries WHERE substr(namespace,1,length(?))=? LIMIT 1`,
              key,
              key,
            );
            return !used;
          },
        }
      : {}),
    transaction: (callback) =>
      connection.transaction(async (tx) => {
        const token = scoped(tx);
        if (!catalog) return callback(token);
        catalogTransactions.set(token, { connection, tx });
        try {
          return await callback(token);
        } finally {
          catalogTransactions.delete(token);
        }
      }),
    onSessionRemoved: (hook) => namespace.onSessionRemoved((sessionId, tx) => hook(sessionId, scoped(tx))),
  };
}

/** Called only by the server scope's projection, never with a plugin-provided identity. */
export function namespaceFactory(db: PoDb, ready: (prefix: string, ownerPackage: string) => Promise<void>) {
  const finalizers = new Set<() => Promise<void>>();
  const admit = async (ownerPackage: string) => {
    const prefix = sanitizePluginDbPrefix(ownerPackage);
    await ready(prefix, ownerPackage);
    const namespace = scopedNamespace(db.namespace(prefix, { ownerPackage }), db);
    namespace.onClose = (callback) => {
      let closing: Promise<void> | undefined;
      const finish = (): Promise<void> =>
        (closing ??= namespace.transaction(callback).finally(() => finalizers.delete(finish)));
      finalizers.add(finish);
      return finish;
    };
    return namespace;
  };
  return Object.assign(admit, {
    async close() {
      const results = await Promise.allSettled(Array.from(finalizers, (finish) => finish()));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  });
}
