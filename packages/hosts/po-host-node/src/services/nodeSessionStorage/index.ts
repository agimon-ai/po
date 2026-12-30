import fs from 'node:fs/promises';
import path from 'node:path';

import {
  DURABLE_DIRECTORY,
  SessionStorage,
  type PoSessionStorageService,
  type PoStoredSession,
} from '@agimon-ai/po-persist';
import type { HistoryOwnership } from '@agimon-ai/po-persist';
import { Layer } from 'effect';

import { createHistoryOwnership } from '../historyOwnership';
import { openReadOnlyDurableStorage, openSqliteSessionStorage, sqliteSessionFile } from '../sqliteSessionStorage';

export { openPostgresSessionStores } from './postgres';

export interface NodeSessionStorageOptions {
  readonly sessions?: PoSessionStorageService;
  /** Where the launching entry keeps agent sessions. Without it every call refuses. */
  readonly sessionsRoot?: string;
  /** Shared ownership for every session this store opens; created on first open when absent. */
  readonly historyOwnership?: HistoryOwnership;
}

/** One lock-owned durable-v1 SQLite file per agent session. */
export function createNodeSessionStorage(options: NodeSessionStorageOptions): PoSessionStorageService {
  if (options.sessions !== undefined) return options.sessions;
  let historyOwnership = options.historyOwnership;
  const root = () => {
    if (options.sessionsRoot === undefined) throw new Error('This Node platform was given no sessions root.');
    return options.sessionsRoot;
  };
  return {
    abiVersion: 1,
    openExclusiveExisting(sessionId, context) {
      return this.open({ sessionId, existing: true }, context);
    },
    async open(request, context) {
      historyOwnership ??= createHistoryOwnership();
      const opened = await openSqliteSessionStorage({ ...request, sessionsRoot: root(), historyOwnership }, context);
      return {
        storage: opened.storage,
        assertWritable: () => opened.historyLease.assertQuiescent(),
        async release(releaseContext) {
          // The lease outlives a failed close so no second writer opens a file still being written.
          await opened.session.close(releaseContext);
          await opened.historyLease.release();
        },
      };
    },
    openReadOnly: async (sessionId) => openReadOnlyDurableStorage(sqliteSessionFile(root(), sessionId)),
    async list() {
      const directory = path.join(root(), DURABLE_DIRECTORY);
      const files = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const stored: PoStoredSession[] = [];
      for (const file of files) {
        if (!/^[a-zA-Z0-9_-]+\.sqlite$/u.test(file)) continue;
        const { mtimeMs } = await fs.stat(path.join(directory, file));
        stored.push({ sessionId: path.basename(file, '.sqlite'), updatedAt: mtimeMs });
      }
      return stored;
    },
    async remove(sessionId) {
      const file = sqliteSessionFile(root(), sessionId);
      historyOwnership ??= createHistoryOwnership();
      let lease: Awaited<ReturnType<HistoryOwnership['acquire']>>;
      try {
        lease = await historyOwnership.acquire(file);
      } catch (error) {
        const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
        if (cause?.code === 'EEXIST') return 'busy';
        throw error;
      }
      try {
        for (const suffix of ['', '-wal', '-shm']) await fs.rm(`${file}${suffix}`, { force: true });
      } finally {
        // Releasing removes the lock file, so a removed session leaves no lock behind.
        await lease.release();
      }
      return 'removed';
    },
  };
}

/** Binds lock-owned durable-v1 session files as the `SessionStorage` service. */
export const NodeSessionStorageLive = (options: NodeSessionStorageOptions): Layer.Layer<SessionStorage> =>
  Layer.succeed(SessionStorage)(createNodeSessionStorage(options));
