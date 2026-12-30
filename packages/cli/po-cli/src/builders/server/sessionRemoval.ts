import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import type { OpenSessionRecord, RemovedSession } from '@agimon-ai/po-core/history';
import {
  BACKGROUND_CONTEXT,
  readSessionFileDirectories,
  removeSessionFiles,
  type PoPlatform,
} from '@agimon-ai/po-core/platform';
import type { PoDb } from '@agimon-ai/po-db';
import { createRegistryTransaction } from '@agimon-ai/po-registry';
import type { OpenSessionRegistry } from '@agimon-ai/po-session/history';

import { cliHost, path } from '../../bin/hostBootstrap';
import { removalTransaction } from '../../services/sessionRemoval';
export {
  SESSION_REMOVAL_OWNER,
  SESSION_REMOVAL_RETENTION_MS,
  SESSION_REMOVAL_CLAIM_TTL_MS,
} from '../../services/sessionRemoval';
import { selectSessionEntries, type SessionHome } from './sandboxSessionHandoff';

export const SESSION_REMOVAL_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SESSION_BUSY = 'busy';
export const SESSION_REMOVAL_UNAVAILABLE = 'Session removal is unavailable right now; try again.';
export function openSessionRemovalStore(db: PoDb, options: { now?: () => number; homeScope?: string } = {}) {
  return removalTransaction(db.connection, options.homeScope ?? '', options.now ?? Date.now);
}
type Directories = Awaited<ReturnType<typeof readSessionFileDirectories>>;
interface CleanupProgress {
  readonly directories: Directories;
  checkpoint(directories: Directories): Promise<void>;
}
/**
 * Tears one stored session down: reads its file folders first (they are recorded inside its database), deletes the
 * database behind its lease, then its artifact and temp folders and every entry named for it. `'busy'` leaves
 * everything in place while a live owner holds the lease.
 */
export async function purgeSession(options: {
  readonly platform: PoPlatform;
  readonly progress?: CleanupProgress;
  readonly sessionId: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Where its artifacts live when the session recorded no agent folder. */
  readonly defaultAgentDirectory: string;
  readonly home: SessionHome;
}): Promise<'removed' | 'busy'> {
  const { platform, sessionId } = options;
  if (platform.sessions.remove === undefined) throw new Error('This host cannot delete stored sessions.');
  // Save the directories before deleting the only database that knows about them.
  const stored = (await platform.sessions.list(BACKGROUND_CONTEXT)).some((entry) => entry.sessionId === sessionId);
  if (!platform.path) throw new Error('Session removal requires a host path service.');
  const directories = stored
    ? await readSessionFileDirectories(platform.sessions, sessionId, platform.path)
    : options.progress?.directories;
  await options.progress?.checkpoint(directories);
  if ((await platform.sessions.remove(sessionId, BACKGROUND_CONTEXT)) === SESSION_BUSY) return SESSION_BUSY;
  await removeSessionFiles({
    platform,
    sessionId,
    environment: options.environment,
    artifactDirectory: path.join(
      directories?.agentDirectory ?? options.defaultAgentDirectory,
      'po-artifacts',
      sessionId,
    ),
    ...(directories === undefined ? {} : { directories }),
  });
  // rm never follows a symbolic link: it unlinks the link itself and does not descend into linked folders.
  for (const entry of await selectSessionEntries(options.home.agentDir, options.home.poHome, sessionId))
    await createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
      resolvePath: (base, target) => path.resolve(base, target),
    }).rm(path.join(options.home[entry.base], entry.relative), { recursive: true, force: true });
  return 'removed';
}

export interface HostSessionRemovalOptions {
  /** The host's po-db, once its global scope provides one. */
  database(): Promise<PoDb | undefined>;
  readonly homeScope: string;
  readonly openSessions: OpenSessionRegistry;
  /** Best-effort History summary of a stored session, for its "Recently removed" row. */
  summary(
    sessionId: string,
    workspaceId: string,
  ): Promise<{ name?: string; firstMessage: string; createdAt: string } | undefined>;
  isLive(sessionId: string): boolean;
  purge(sessionId: string, progress: CleanupProgress): Promise<'removed' | 'busy'>;
  onNotice(message: string): void;
  readonly now?: () => number;
  readonly intervalMs?: number;
}

export interface HostSessionRemoval {
  /** Hides a dormant host session: records it and drops its open-session record. Touches no file. */
  mark(sessionId: string): Promise<void>;
  /** `active` plus every removed id, for the History exclusion set. */
  hidden(active: Iterable<string>): Promise<Set<string>>;
  list(workspaceId: string): Promise<RemovedSession[]>;
  restore(workspaceId: string, sessionId: string): Promise<boolean>;
  /** Purges every due row once; answers the purged ids. */
  sweep(): Promise<string[]>;
  /** Sweeps now, then every interval, on a timer that never holds the process open. */
  start(): void;
  /** Stops the timer and waits for a sweep in flight. */
  stop(): Promise<void>;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createHostSessionRemoval(options: HostSessionRemovalOptions): HostSessionRemoval {
  const store = async () => {
    const db = await options.database();
    return db && openSessionRemovalStore(db, options);
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<string[]> | undefined;
  let stopped = false;

  const sweepOnce = async (): Promise<string[]> => {
    const db = await options.database();
    if (db === undefined) return [];
    const current = openSessionRemovalStore(db, options);
    const purged: string[] = [];
    for (const sessionId of await current.due()) {
      if (stopped) break;
      const claim = await current.claim(sessionId);
      if (claim === undefined) continue;
      try {
        const saved = await current.cleanup(sessionId, claim);
        if (
          options.isLive(sessionId) ||
          (await createRegistryTransaction(db.connection, options.homeScope).sessions.get(sessionId))
        ) {
          await current.release(sessionId, claim);
          continue;
        }
        const progress: CleanupProgress = {
          directories: saved === null ? undefined : JSON.parse(saved).directories,
          checkpoint: (directories) => current.checkpoint(sessionId, claim, JSON.stringify({ directories })),
        };
        if ((await options.purge(sessionId, progress)) === SESSION_BUSY) {
          await current.release(sessionId, claim, saved === null);
          continue;
        }
        // Positive evidence of the purge, before the removal row goes: plugins clean the session's rows from it
        // (now, or when an unloaded plugin next mounts), never from absence in a session listing.
        await db.purgeSession(sessionId, async (tx) => {
          if (await createRegistryTransaction(tx, options.homeScope).sessions.get(sessionId))
            throw new Error('Session reopened during purge');
          if (!(await removalTransaction(tx, options.homeScope, options.now ?? Date.now).done(sessionId, claim)))
            throw new Error('Lost removal claim');
        });
        purged.push(sessionId);
      } catch (error) {
        await current.release(sessionId, claim).catch((releaseError: unknown) => {
          options.onNotice(`Could not release removal claim for ${sessionId}: ${message(releaseError)}`);
        });
        options.onNotice(`Removed session ${sessionId} could not be deleted yet: ${message(error)}`);
      }
    }
    return purged;
  };
  const sweep = (): Promise<string[]> => {
    running ??= sweepOnce().finally(() => {
      running = undefined;
    });
    return running;
  };
  const background = (): void => {
    void sweep().catch((error: unknown) => options.onNotice(`Removed sessions sweep failed: ${message(error)}`));
  };

  return {
    async mark(sessionId) {
      const record = options.openSessions.get(sessionId);
      if (!record) throw new Error('Session not found.');
      try {
        const db = await options.database();
        if (!db) throw new Error(SESSION_REMOVAL_UNAVAILABLE);
        const summary = await options.summary(sessionId, record.workspaceId).catch(() => undefined);
        let committed = false;
        await options.openSessions.remove(sessionId, async (entry) => {
          if (entry.generation !== record.generation || entry.workspaceId !== record.workspaceId) return false;
          committed = await db.connection.transaction(async (tx) => {
            const { sessions } = createRegistryTransaction(tx, options.homeScope);
            if (!(await sessions.remove(sessionId, entry))) return false;
            const current = removalTransaction(tx, options.homeScope, options.now ?? Date.now);
            if (
              !(await current.mark(
                {
                  sessionId,
                  workspaceId: entry.workspaceId,
                  name: summary?.name ?? entry.name,
                  firstMessage: summary?.firstMessage ?? '',
                  createdAt: summary?.createdAt ?? entry.createdAt,
                },
                JSON.stringify(entry),
              ))
            )
              throw new Error('Session already marked removed');
            return true;
          });
          return committed;
        });
        if (!committed) throw new Error('Session no longer open');
      } catch (error) {
        options.onNotice('Session ' + sessionId + ' could not be marked removed: ' + message(error));
        throw new Error(SESSION_REMOVAL_UNAVAILABLE);
      }
    },
    async hidden(active) {
      const ids = new Set(active);
      try {
        for (const id of (await (await store())?.ids()) ?? []) ids.add(id);
      } catch (error) {
        // ponytail: an unreadable removal table shows removed sessions in History until it reads again.
        options.onNotice(`Removed sessions could not be read: ${message(error)}`);
      }
      return ids;
    },
    async list(workspaceId) {
      const current = await store();
      if (current === undefined) return [];
      return (await current.list(workspaceId)).map((row) => {
        const removedAt = new Date(row.removedAt).toISOString();
        return {
          id: row.sessionId,
          ...(row.name === '' ? {} : { name: row.name }),
          firstMessage: row.firstMessage,
          createdAt: row.createdAt,
          // ponytail: the table keeps no last-write time; the removal is the session's last change.
          updatedAt: removedAt,
          removedAt,
          purgeAt: new Date(row.purgeAfter).toISOString(),
        };
      });
    },
    async restore(workspaceId, sessionId) {
      const db = await options.database();
      if (!db) throw new Error(SESSION_REMOVAL_UNAVAILABLE);
      const snapshot = await openSessionRemovalStore(db, options).snapshot(workspaceId, sessionId);
      if (!snapshot) return false;
      const record: OpenSessionRecord = JSON.parse(snapshot);
      if (record.sessionId !== sessionId || record.workspaceId !== workspaceId)
        throw new Error('Invalid removal snapshot');
      return options.openSessions.add(record, async (next, previous) => {
        if (previous) return false;
        return db.connection.transaction(async (tx) => {
          if (
            !(await removalTransaction(tx, options.homeScope, options.now ?? Date.now).restore(
              workspaceId,
              sessionId,
              snapshot,
            ))
          )
            return false;
          if (!(await createRegistryTransaction(tx, options.homeScope).sessions.create(next)))
            throw new Error('Session already open');
          return true;
        });
      });
    },
    sweep,
    start() {
      if (timer !== undefined || stopped) return;
      background();
      timer = setInterval(background, options.intervalMs ?? SESSION_REMOVAL_SWEEP_INTERVAL_MS);
      timer.unref?.();
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      // Only wait for the sweep to end. Whoever started it already reports its failure.
      await Promise.allSettled([running]);
    },
  };
}
