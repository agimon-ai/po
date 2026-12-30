import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { DoDeadlines, setSlot } from './doDeadlines';
import { r2Id } from './r2Keys';

/** Constructed by the admitted session, never deserialized from a shell request. */
export interface RunOwner {
  sessionId: string;
  authority: string;
  actor: string;
  orgId: string;
  incarnation: number;
  workspaceRevision: string;
  approvedOperation: string;
  trustClass: 'trusted-session';
}

export interface RunLease {
  runId: string;
  leaseGeneration: number;
  callbackToken: string;
}

export interface RunUpdate {
  status?: 'succeeded' | 'failed' | 'cancelled';
  logOffset?: number;
}

export interface RunState {
  runId: string;
  leaseGeneration: number;
  owner: RunOwner;
  status: 'running' | 'orphaned' | NonNullable<RunUpdate['status']>;
  cancellation: boolean;
  heartbeat: number;
  logOffset: number;
}

const TIMEOUT = 120_000;
const digest = (token: string) => sha256(token);

function ownerKey(org: string, owner: RunOwner) {
  const { sessionId, authority, actor, orgId, incarnation, workspaceRevision, approvedOperation, trustClass } = owner;
  r2Id(sessionId);
  if (
    orgId !== org ||
    trustClass !== 'trusted-session' ||
    !Number.isSafeInteger(incarnation) ||
    incarnation < 1 ||
    ![authority, actor, workspaceRevision, approvedOperation].every(
      (field) => typeof field === 'string' && field.trim(),
    )
  )
    throw new Error('Invalid run authority');
  return JSON.stringify({
    sessionId,
    authority,
    actor,
    orgId,
    incarnation,
    workspaceRevision,
    approvedOperation,
    trustClass,
  });
}

/** Binding-only. Each callback is a single conditional write, including after a restart. */
export class RunSupervisor {
  readonly #deadlines: DoDeadlines;
  constructor(private readonly storage: DurableObjectStorage) {
    this.#deadlines = new DoDeadlines(storage);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS workspace_runs (
        generation INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT UNIQUE NOT NULL, session_id TEXT NOT NULL,
        owner TEXT NOT NULL, callback_hash TEXT, status TEXT NOT NULL, cancellation INTEGER NOT NULL DEFAULT 0,
        heartbeat INTEGER NOT NULL, log_offset INTEGER NOT NULL DEFAULT 0)`);
    storage.sql.exec('CREATE INDEX IF NOT EXISTS workspace_runs_due ON workspace_runs(status, heartbeat)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS workspace_runs_session ON workspace_runs(session_id)');
  }

  async start(org: string, owner: RunOwner, checkScope: () => void): Promise<RunLease> {
    const key = ownerKey(org, owner);
    const runId = crypto.randomUUID();
    const callbackToken = crypto.randomUUID();
    // Arm first: a crash may leave an early wake, never a live lease without recovery.
    await this.#deadlines.update((state) => {
      const at = Date.now() + TIMEOUT + 1;
      setSlot(state, 'workspace-sync', Math.min(state.slots['workspace-sync']?.at ?? Infinity, at));
    });
    checkScope();
    const [row] = this.storage.sql
      .exec<{ generation: number }>(
        `INSERT INTO workspace_runs(run_id,session_id,owner,callback_hash,status,heartbeat)
       VALUES(?,?,?,?,'running',?) RETURNING generation`,
        runId,
        owner.sessionId,
        key,
        digest(callbackToken),
        Date.now(),
      )
      .toArray();
    return { runId, leaseGeneration: row.generation, callbackToken };
  }

  update(lease: RunLease, { status, logOffset }: RunUpdate): RunState {
    if (
      (status !== undefined && !['succeeded', 'failed', 'cancelled'].includes(status)) ||
      (logOffset !== undefined && (!Number.isSafeInteger(logOffset) || logOffset < 0)) ||
      typeof lease.callbackToken !== 'string' ||
      !Number.isSafeInteger(lease.leaseGeneration)
    )
      throw new Error('Invalid run update');
    const now = Date.now();
    const [row] = this.storage.sql
      .exec(
        `UPDATE workspace_runs SET heartbeat=CASE WHEN cancellation=1 THEN heartbeat ELSE ? END,
       log_offset=COALESCE(?,log_offset),
       status=CASE WHEN ? IS NULL THEN status WHEN cancellation=1 THEN 'cancelled' ELSE ? END,
       callback_hash=CASE WHEN ? IS NULL THEN callback_hash ELSE NULL END
       WHERE run_id=? AND generation=? AND callback_hash=? AND status='running' AND heartbeat>=?
       AND log_offset<=COALESCE(?,log_offset) RETURNING run_id`,
        now,
        logOffset ?? null,
        status ?? null,
        status ?? null,
        status ?? null,
        r2Id(lease.runId),
        lease.leaseGeneration,
        digest(lease.callbackToken),
        now - TIMEOUT,
        logOffset ?? null,
      )
      .toArray();
    if (!row) throw new Error('Invalid or stale run callback');
    return this.#state(lease.runId);
  }

  read(org: string, runId: string, owner: RunOwner, cancel = false): RunState {
    const key = ownerKey(org, owner);
    const state = this.#state(r2Id(runId));
    if (JSON.stringify(state.owner) !== key) throw new Error('Invalid run owner');
    if (state.status === 'running' && state.heartbeat < Date.now() - TIMEOUT) {
      this.#expire();
      return this.#state(runId);
    }
    if (cancel && state.status === 'running') {
      this.storage.sql.exec('UPDATE workspace_runs SET cancellation=1 WHERE run_id=?', runId);
      state.cancellation = true;
    }
    return state;
  }

  #state(runId: string): RunState {
    const [row] = this.storage.sql
      .exec<{
        generation: number;
        owner: string;
        status: RunState['status'];
        cancellation: number;
        heartbeat: number;
        log_offset: number;
      }>('SELECT generation,owner,status,cancellation,heartbeat,log_offset FROM workspace_runs WHERE run_id=?', runId)
      .toArray();
    if (!row) throw new Error('Invalid run owner');
    return {
      runId,
      leaseGeneration: row.generation,
      owner: JSON.parse(row.owner),
      status: row.status,
      cancellation: Boolean(row.cancellation),
      heartbeat: row.heartbeat,
      logOffset: row.log_offset,
    };
  }

  #expire() {
    this.storage.sql.exec(
      `UPDATE workspace_runs SET status='orphaned', callback_hash=NULL, cancellation=1
      WHERE status='running' AND heartbeat<?`,
      Date.now() - TIMEOUT,
    );
  }

  async alarm() {
    const slot = await this.#deadlines.get('workspace-sync');
    if (!slot) return;
    this.#expire();
    const [row] = this.storage.sql
      .exec<{ at: number | null }>("SELECT MIN(heartbeat) AS at FROM workspace_runs WHERE status='running'")
      .toArray();
    await this.#deadlines.update((state) => {
      // A concurrent start has already rearmed this lane. Do not clear its recovery alarm.
      if (state.slots['workspace-sync']?.gen !== slot.gen) return;
      if (row.at === null) delete state.slots['workspace-sync'];
      else setSlot(state, 'workspace-sync', row.at + TIMEOUT + 1);
    });
  }

  release(sessionId: string) {
    this.storage.sql.exec('DELETE FROM workspace_runs WHERE session_id=?', sessionId);
  }

  purge() {
    this.storage.sql.exec('DELETE FROM workspace_runs');
  }
}
