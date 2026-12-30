// The durable lease row that makes one host the writer of a Postgres session. Nothing holds a connection or a
// session-level advisory lock while a session is open: the row is the ownership, renewed by a heartbeat, taken over only
// after it expired, and every commit re-checks it under a transaction-scoped advisory lock.

import type { DbConnection, DbExecutor } from '@agimon-ai/po-contract/db';

import { SessionLeaseHeldError, StaleSessionOwnerError } from '../../dataTypes/persistErrors';

/** One writer's claim on a session: `epoch` grows on every takeover, fencing out the owner before it. */
export interface SessionLease {
  readonly sessionId: string;
  readonly ownerId: string;
  readonly epoch: number;
}

type LeaseRow = { readonly owner_id: string; readonly fenced_epoch: number; readonly live: boolean };

const EXPIRES = "now() + CAST(? AS DOUBLE PRECISION) * INTERVAL '1 millisecond'";

/** Serializes every transaction that touches one session's lease or rows, until that transaction ends. */
export async function lockSession(tx: DbExecutor, sessionId: string): Promise<void> {
  await tx.get('SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked', sessionId);
}

async function readLease(tx: DbExecutor, sessionId: string): Promise<LeaseRow | undefined> {
  const row = await tx.get<LeaseRow>(
    'SELECT owner_id, fenced_epoch, expires_at > now() AS live FROM leases WHERE session_id = ?',
    sessionId,
  );
  return row === undefined ? undefined : { ...row, fenced_epoch: Number(row.fenced_epoch) };
}

/** Whether a live lease holds the session; read under the session lock of `tx`. */
export async function isSessionLeased(tx: DbExecutor, sessionId: string): Promise<boolean> {
  return (await readLease(tx, sessionId))?.live === true;
}

/**
 * Claims the session for `ownerId` for `ttlMs`: a free or expired lease is taken over with the next epoch, a live
 * one (any owner, this one included) is refused with `SessionLeaseHeldError`.
 */
export function acquireSessionLease(
  connection: DbConnection,
  sessionId: string,
  options: { readonly ownerId: string; readonly ttlMs: number },
): Promise<SessionLease> {
  return connection.transaction(async (tx) => {
    await lockSession(tx, sessionId);
    const row = await readLease(tx, sessionId);
    if (row?.live === true)
      throw new SessionLeaseHeldError({ message: `Session ${sessionId} is open in another writer`, sessionId });
    const epoch = (row?.fenced_epoch ?? 0) + 1;
    await tx.run(
      `INSERT INTO leases (session_id, owner_id, fenced_epoch, expires_at) VALUES (?, ?, ?, ${EXPIRES})
        ON CONFLICT (session_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, fenced_epoch = EXCLUDED.fenced_epoch,
        expires_at = EXCLUDED.expires_at`,
      sessionId,
      options.ownerId,
      epoch,
      options.ttlMs,
    );
    return { sessionId, ownerId: options.ownerId, epoch };
  });
}

/** Extends a held lease by `ttlMs`; false once it was taken over or removed. */
export async function renewSessionLease(
  connection: DbConnection,
  lease: SessionLease,
  ttlMs: number,
): Promise<boolean> {
  const changed = await connection.runCounted(
    `UPDATE leases SET expires_at = ${EXPIRES} WHERE session_id = ? AND owner_id = ? AND fenced_epoch = ?`,
    ttlMs,
    lease.sessionId,
    lease.ownerId,
    lease.epoch,
  );
  return changed > 0;
}

/** Inside a commit: takes the session lock and refuses a writer whose lease is no longer the stored one. */
export async function verifySessionLease(tx: DbExecutor, lease: SessionLease): Promise<void> {
  await lockSession(tx, lease.sessionId);
  const row = await readLease(tx, lease.sessionId);
  if (row === undefined || row.owner_id !== lease.ownerId || row.fenced_epoch !== lease.epoch)
    throw new StaleSessionOwnerError({
      message: `Session ${lease.sessionId} was taken over by another writer; this writer may no longer commit`,
      sessionId: lease.sessionId,
    });
}

/** Gives the lease up, only while it is still this owner's. */
export async function releaseSessionLease(connection: DbConnection, lease: SessionLease): Promise<void> {
  await connection.run(
    'DELETE FROM leases WHERE session_id = ? AND owner_id = ? AND fenced_epoch = ?',
    lease.sessionId,
    lease.ownerId,
    lease.epoch,
  );
}
