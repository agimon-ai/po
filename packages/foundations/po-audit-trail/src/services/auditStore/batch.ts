import type { AuditResourceRef, AuditStoreMutation } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { sql } from 'drizzle-orm';
import { Effect, Schedule } from 'effect';

import { AuditStoreOperationError } from '../../dataTypes/AuditStoreOperationError';
import type { AuditTrailModel } from './model';
import { queries } from './queries';

export type RunBatch = (effect: Effect.Effect<void>, options?: { signal: AbortSignal }) => unknown;
const BATCH_SIZE = 50;
const MAX_PENDING = 500;
const FLUSH_MS = 100;
const MAX_FENCES = 4096;
type Validate = (input: AuditStoreMutation) => AuditStoreMutation;
type Write = (tx: ScopedPoDbTransaction, inputs: readonly AuditStoreMutation[]) => Promise<void>;

// Serialize with permanent removal across host processes, never inside the producer hook.
async function lock(tx: ScopedPoDbTransaction) {
  await tx.query<AuditTrailModel>('auditTrail').variant({
    default: async () => {},
    postgres: ({ write }) => write(sql`SELECT pg_advisory_xact_lock(hashtextextended(${tx.prefix}, 0)) AS locked`),
  });
}

/** Upgrade path only. New writes never populate the old staging table. */
export async function recoverStaged(tx: ScopedPoDbTransaction, validate: Validate, write: Write) {
  await lock(tx);
  let count: number;
  do {
    const rows = await queries(tx)
      .selectPending(sql`sequence_id`)
      .limit(BATCH_SIZE);
    count = rows.length;
    if (!count) break;
    await write(
      tx,
      rows.map((row) => validate(JSON.parse(row.mutation_ref))),
    );
    await queries(tx)
      .deletePending()
      .where(sql`entry_id IN ${rows.map((row) => row.entry_id)}`);
  } while (count === BATCH_SIZE);
}

/** Host-scoped, best-effort queue. Appends acknowledge memory admission, not crash durability. */
export function createBatchWriter(
  db: ScopedPoDbNamespace,
  validate: Validate,
  privateSession: (ref: AuditResourceRef) => string | undefined,
  write: Write,
  record: (input: AuditStoreMutation) => void,
  fork: RunBatch,
  afterDrain: (fencesComplete: boolean) => void,
) {
  const pending: AuditStoreMutation[] = [];
  // A cache hint must not reintroduce an already purged actor before the durable fence runs.
  const purged = new Set<string>();
  let fencesComplete = true;
  let closed = false;
  let wake: { controller: AbortController; immediate: boolean } | undefined;
  let background = false;
  let waiting = 0;
  let active: Promise<void> | undefined;
  let committed = 0;

  function fence(sessionId: string) {
    if (purged.size < MAX_FENCES) purged.add(sessionId);
    else fencesComplete = false;
  }
  function cancelWake() {
    wake?.controller.abort();
    wake = undefined;
  }
  async function deliver(size: number) {
    const rows = pending.slice(0, size);
    await db.transaction(async (tx) => {
      await lock(tx);
      await write(tx, rows);
    });
    pending.splice(0, size);
    committed += size;
    afterDrain(fencesComplete);
  }
  // A barrier only waits for work already admitted. Concurrent history and shutdown share a writer.
  async function drain(target: number) {
    while (committed < target) {
      active ??= deliver(Math.min(BATCH_SIZE, target - committed)).finally(() => {
        active = undefined;
      });
      await active;
    }
  }
  function schedule() {
    if (closed || background || !pending.length) return;
    const full = pending.length >= BATCH_SIZE;
    if (wake && (!full || wake.immediate)) return;
    cancelWake();
    const controller = new AbortController();
    wake = { controller, immediate: full };
    const start = Effect.suspend(() => {
      if (wake?.controller !== controller || closed) return Effect.void;
      wake = undefined;
      background = true;
      const target = committed + pending.length;
      return Effect.tryPromise({
        try: () => drain(target),
        catch: (cause) => new AuditStoreOperationError({ cause }),
      }).pipe(
        Effect.retry({ times: 2, schedule: Schedule.exponential(100) }),
        Effect.ensuring(
          Effect.sync(() => {
            background = false;
          }),
        ),
        Effect.matchEffect({
          onFailure: () =>
            Effect.logWarning('Audit delivery deferred until the next append, history request or shutdown.'),
          onSuccess: () => Effect.sync(schedule),
        }),
      );
    });
    fork((full ? Effect.yieldNow : Effect.sleep(FLUSH_MS)).pipe(Effect.andThen(start)), { signal: controller.signal });
  }
  function flush() {
    cancelWake();
    return drain(committed + pending.length);
  }
  async function writePending(tx: ScopedPoDbTransaction) {
    const snapshot = pending.slice();
    for (let i = 0; i < snapshot.length; i += BATCH_SIZE) await write(tx, snapshot.slice(i, i + BATCH_SIZE));
  }
  // The ordinary namespace grant expires before consumer teardown. Admit the last drain now.
  const finish = db.onClose?.(async (tx) => {
    closed = true;
    cancelWake();
    await lock(tx);
    await writePending(tx);
  });
  return {
    async recover() {
      const rows = await db.transaction(async (tx) => {
        await recoverStaged(tx, validate, write);
        return queries(tx)
          .selectPurgedSessions()
          .limit(MAX_FENCES + 1);
      });
      for (const row of rows) fence(row.session_id);
    },
    async beforePurge(sessionId: string, tx: ScopedPoDbTransaction) {
      fence(sessionId);
      // This callback already owns the database transaction. Never await a writer waiting for it.
      // Replay is idempotent; retain the queue until the outer transaction has actually committed.
      await writePending(tx);
    },
    async append(raw: AuditStoreMutation) {
      if (closed) throw new Error('Audit writer unavailable');
      const input = validate(raw);
      const owner = privateSession(input.resource);
      if (input.previousResource) privateSession(input.previousResource);
      // Bound blocked producers too. Beyond one batch, let the producer's retry policy take over.
      if (pending.length >= MAX_PENDING) {
        if (waiting >= BATCH_SIZE) throw new Error('Audit writer full');
        waiting++;
        try {
          await drain(committed + BATCH_SIZE);
        } finally {
          waiting--;
        }
        if (closed || pending.length >= MAX_PENDING) throw new Error('Audit writer unavailable or full');
      }
      const actor = input.actor;
      if (
        (owner && purged.has(owner)) ||
        (actor.kind === 'assistant' &&
          (purged.has(actor.sessionId) || (actor.parentSessionId && purged.has(actor.parentSessionId))))
      )
        return;
      pending.push(input);
      if (fencesComplete || (!owner && actor.kind !== 'assistant')) record(input);
      schedule();
    },
    flush,
    async close() {
      closed = true;
      cancelWake();
      if (finish) await finish();
      else await flush();
    },
  };
}
