import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { piAgentDirectoryPure } from '@agimon-ai/po-contract/piSettings';
import { Effect, Exit, Queue, Scope } from 'effect';

export interface HostExecutionPermit {
  (): void;
  attachProcess?(pid: number): Promise<void>;
}

interface CommandCapRule {
  readonly id: string;
  readonly limit: number;
  readonly commands: readonly string[];
}

interface AcquireOptions {
  buckets?: readonly string[];
  onQueued?: (info: { position: number; buckets: readonly string[] }) => void | Promise<void>;
}

export interface HostExecutionBudget {
  acquire(signal?: AbortSignal, options?: AcquireOptions): Promise<HostExecutionPermit>;
  getCommandCaps(): readonly CommandCapRule[];
  getWorkerLimit?(): number | undefined;
  getSnapshot(): Readonly<{ running: number; queued: number; limit: number }>;
  close(): void;
}

interface ResourcePolicy {
  readonly heavyJobs: number;
  readonly runnerWorkerBudget?: number;
}

interface Waiter {
  buckets: readonly string[];
  ready: boolean;
  resolve(lease: HostExecutionPermit): void;
  reject(reason: unknown): void;
  detach(): void;
}

interface StoredLease {
  token: string;
  owner_pid: number;
  child_pid: number | null;
}

const MAX_QUEUED_JOBS = 128;
const RETRY_MS = 100;
const HEAVY = 'heavy';

function busy(error: unknown): boolean {
  return error instanceof Error && /database (?:is )?(?:locked|busy)/i.test(error.message);
}

function alive(pid: number | null): boolean {
  if (pid === null || !Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

function zombie(pid: number): boolean {
  if (process.platform === 'win32') return false;
  const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 1_000 });
  return result.status === 0 && result.stdout.trim().startsWith('Z');
}

/** A local FIFO with atomic host-wide permits. SQLite never waits on its calling thread. */
export function createExecutionBudget(
  limit = 2,
  databasePath = ':memory:',
  commandCaps: readonly CommandCapRule[] = [],
  resources?: () => ResourcePolicy,
): HostExecutionBudget {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Heavy-job limit must be a positive integer');
  // Only the stable host ceiling is persisted. A temporary reduction must not
  // pin other hosts or queued work until the last long-running lease exits.
  const heavyLimit = () => Math.min(limit, resources?.().heavyJobs ?? limit);
  const limits = new Map([[HEAVY, limit]]);
  const rules = Object.freeze(
    commandCaps.map(({ id, limit, commands }) => {
      if (limits.has(id) || !Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError(`Invalid host execution bucket: ${id}`);
      limits.set(id, limit);
      return Object.freeze({ id, limit, commands: Object.freeze([...commands]) });
    }),
  );
  const owned = new Set<string>();
  const released = new Set<string>();
  const queue: Waiter[] = [];
  const scope = Scope.makeUnsafe();
  const wakeups = Effect.runSync(Queue.bounded<void>(1));
  // A full queue already has a wake pending. Never suspend a caller to send another.
  const wake = (): void => {
    Queue.offerUnsafe(wakeups, undefined);
  };
  let database: DatabaseSync | undefined;
  let directoryReady: Promise<unknown> | undefined;
  let closed = false;

  const connection = (): DatabaseSync => {
    if (database) return database;
    const next = new DatabaseSync(databasePath, { timeout: 0 });
    try {
      next.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS execution_leases (token TEXT PRIMARY KEY, owner_pid INTEGER NOT NULL, child_pid INTEGER, job_limit INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS execution_lease_buckets (
          token TEXT NOT NULL, bucket TEXT NOT NULL, bucket_limit INTEGER NOT NULL,
          owner_pid INTEGER NOT NULL, child_pid INTEGER, PRIMARY KEY (token, bucket)
        );
      `);
      database = next;
      return next;
    } catch (error) {
      next.close();
      throw error;
    }
  };

  const transaction = <T>(run: (db: DatabaseSync) => T): T => {
    const db = connection();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  const deleteLease = (db: DatabaseSync, token: string): void => {
    db.prepare('DELETE FROM execution_leases WHERE token = ?').run(token);
    db.prepare('DELETE FROM execution_lease_buckets WHERE token = ?').run(token);
  };

  const claim = (buckets: readonly string[]): string | undefined => {
    try {
      return transaction((db) => {
        // Only heavy leases go in the old table. Older hosts still count exactly
        // the heavy work; named-only leases keep their own process identity.
        const rows = db
          .prepare(`
          SELECT token, owner_pid, child_pid FROM execution_leases
          UNION SELECT token, owner_pid, child_pid FROM execution_lease_buckets
        `)
          .all() as unknown as StoredLease[];
        const live = new Map<number, boolean>();
        const running = (pid: number | null): boolean => {
          if (pid === null) return false;
          let result = live.get(pid);
          if (result === undefined) {
            result = alive(pid) && (pid === process.pid || !zombie(pid));
            live.set(pid, result);
          }
          return result;
        };
        for (const row of rows) {
          // A dead owner can leave a supervised child alive. A zombie does not occupy a slot.
          if (!running(row.owner_pid) && !running(row.child_pid)) deleteLease(db, row.token);
        }
        for (const bucket of buckets) {
          const usage =
            bucket === HEAVY
              ? db.prepare('SELECT COUNT(*) AS used, MIN(job_limit) AS cap FROM execution_leases').get()
              : db
                  .prepare(
                    'SELECT COUNT(*) AS used, MIN(bucket_limit) AS cap FROM execution_lease_buckets WHERE bucket = ?',
                  )
                  .get(bucket);
          const configured = bucket === HEAVY ? heavyLimit() : limits.get(bucket)!;
          if (Number(usage?.used) >= Math.min(configured, Number(usage?.cap ?? configured))) return undefined;
        }
        const token = randomUUID();
        for (const bucket of buckets) {
          if (bucket === HEAVY)
            db.prepare('INSERT INTO execution_leases VALUES (?, ?, NULL, ?)').run(token, process.pid, limit);
          else
            db.prepare('INSERT INTO execution_lease_buckets VALUES (?, ?, ?, ?, NULL)').run(
              token,
              bucket,
              limits.get(bucket)!,
              process.pid,
            );
        }
        return token;
      });
    } catch (error) {
      if (busy(error)) return undefined;
      throw error;
    }
  };

  const lease = (token: string): HostExecutionPermit => {
    owned.add(token);
    const release: HostExecutionPermit = () => {
      if (!owned.has(token) || released.has(token)) return;
      released.add(token);
      flushReleases();
      wake();
    };
    release.attachProcess = async (pid: number): Promise<void> => {
      if (!Number.isSafeInteger(pid) || pid < 1) throw new RangeError('Child PID must be a positive integer');
      // Only admitted jobs use this retry, never every queued agent.
      for (let attempt = 0; ; attempt += 1) {
        if (!owned.has(token) || released.has(token)) return;
        try {
          transaction((db) => {
            db.prepare('UPDATE execution_leases SET child_pid = ? WHERE token = ?').run(pid, token);
            db.prepare('UPDATE execution_lease_buckets SET child_pid = ? WHERE token = ?').run(pid, token);
          });
          return;
        } catch (error) {
          if (!busy(error) || attempt >= 49) throw error;
          await delay(RETRY_MS);
        }
      }
    };
    return release;
  };

  const rejectQueued = (error: unknown): void => {
    for (const waiter of queue.splice(0)) {
      waiter.detach();
      waiter.reject(error);
    }
  };

  const flushReleases = (): void => {
    for (const token of released) {
      try {
        transaction((db) => deleteLease(db, token));
        released.delete(token);
        owned.delete(token);
      } catch (error) {
        // Fail closed: an unreleased permit remains reserved, never over-admitted.
        if (!busy(error)) rejectQueued(error);
        break;
      }
    }
  };

  const admitQueued = (): void => {
    while (!closed && queue[0]?.ready) {
      const waiter = queue[0];
      try {
        const token = claim(waiter.buckets);
        if (!token) break;
        queue.shift();
        waiter.detach();
        waiter.resolve(lease(token));
      } catch (error) {
        queue.shift();
        waiter.detach();
        waiter.reject(error);
      }
    }
  };

  const dispatch = Effect.gen(function* () {
    while (true) {
      flushReleases();
      admitQueued();
      if (closed && !owned.size) {
        database?.close();
        database = undefined;
        yield* Scope.close(scope, Exit.void);
        return;
      }
      if (queue.length || released.size) {
        // Poll only while locally waiting, for writes from other processes. Cleanup
        // alone should not keep Node alive, unlike an outstanding admission request.
        const poll = Effect.callback<void>((resume) => {
          const timer = setTimeout(() => resume(Effect.void), RETRY_MS);
          if (!queue.length) timer.unref();
          return Effect.sync(() => clearTimeout(timer));
        });
        yield* Effect.raceFirst(Queue.take(wakeups), poll);
      } else {
        yield* Queue.take(wakeups);
      }
    }
  });
  Effect.runSync(Effect.forkIn(dispatch, scope));

  return {
    async acquire(signal, options) {
      if (closed) throw new Error('The host execution budget is closed');
      signal?.throwIfAborted();
      const buckets = Object.freeze([...new Set(options?.buckets ?? [HEAVY])].sort());
      if (buckets.length === 0) return () => undefined;
      for (const bucket of buckets) {
        if (!limits.has(bucket)) throw new Error(`Unknown host execution bucket: ${bucket}`);
      }
      if (databasePath !== ':memory:') {
        await (directoryReady ??= mkdir(path.dirname(databasePath), { recursive: true, mode: 0o700 }).catch(
          (error: unknown) => {
            directoryReady = undefined;
            throw error;
          },
        ));
        if (closed) throw new Error('The host execution budget is closed');
        signal?.throwIfAborted();
      }
      if (!queue.length) {
        const token = claim(buckets);
        if (token) return lease(token);
      }
      if (queue.length >= MAX_QUEUED_JOBS) throw new Error('The host heavy-job queue is full');
      return Effect.runPromise(
        Effect.callback<HostExecutionPermit, unknown>((resume) => {
          const remove = (reason: unknown): void => {
            const index = queue.indexOf(waiter);
            if (index === -1) return;
            queue.splice(index, 1);
            waiter.detach();
            resume(Effect.fail(reason));
            wake();
          };
          const onAbort = () => remove(signal?.reason);
          const onQueued = options?.onQueued;
          const waiter: Waiter = {
            buckets,
            ready: onQueued === undefined,
            resolve: (leaseValue) => resume(Effect.succeed(leaseValue)),
            reject: (error) => resume(Effect.fail(error)),
            detach: () => signal?.removeEventListener('abort', onAbort),
          };
          const position = queue.push(waiter);
          signal?.addEventListener('abort', onAbort, { once: true });
          if (signal?.aborted) onAbort();
          else {
            if (onQueued) {
              try {
                const notification = onQueued({ position, buckets });
                if (notification === undefined) waiter.ready = true;
                else
                  void notification.then(() => {
                    waiter.ready = true;
                    wake();
                  }, remove);
              } catch (error) {
                remove(error);
              }
            }
            wake();
          }
          return Effect.sync(() => {
            const index = queue.indexOf(waiter);
            if (index !== -1) queue.splice(index, 1);
            waiter.detach();
          });
        }),
      );
    },
    getCommandCaps: () => rules,
    getWorkerLimit() {
      return resources?.().runnerWorkerBudget;
    },
    getSnapshot: () => ({ running: owned.size, queued: queue.length, limit: heavyLimit() }),
    close() {
      if (closed) return;
      closed = true;
      rejectQueued(new Error('The host execution budget is closed'));
      // Active leases are released by process completion, not by host shutdown alone.
      wake();
    },
  };
}

/** Reused across standalone sessions in a process; server-owned sessions pass their budget explicitly. */
const processBudgets = new Map<string, HostExecutionBudget>();

function budgetConfig(
  environment: Readonly<Record<string, string | undefined>>,
  maxHeavyJobs = 2,
): { file: string; limit: number } {
  return {
    file:
      environment.PO_RUNNER_BUDGET_DB ??
      path.join(piAgentDirectoryPure(environment.HOME ?? os.homedir(), environment), 'execution-budget.db'),
    limit: Number(environment.PO_RUNNER_MAX_HEAVY_JOBS ?? maxHeavyJobs),
  };
}

/** An independently owned handle sharing the same host-wide SQLite admission. */
export function createServerExecutionBudget(
  environment: Readonly<Record<string, string | undefined>>,
  options?: { maxHeavyJobs?: number; commandCaps?: readonly CommandCapRule[] },
  resources?: () => ResourcePolicy,
): HostExecutionBudget {
  const { file, limit } = budgetConfig(environment, options?.maxHeavyJobs ?? (resources ? Number.MAX_SAFE_INTEGER : 2));
  return createExecutionBudget(limit, file, options?.commandCaps, resources);
}

export function sharedExecutionBudget(environment: Readonly<Record<string, string | undefined>>): HostExecutionBudget {
  const { file, limit } = budgetConfig(environment);
  const key = `${file}:${limit}`;
  let budget = processBudgets.get(key);
  if (!budget) {
    budget = createExecutionBudget(limit, file);
    const close = budget.close.bind(budget);
    budget.close = () => {
      processBudgets.delete(key);
      close();
    };
    processBudgets.set(key, budget);
  }
  return budget;
}
