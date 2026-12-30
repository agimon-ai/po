// What a session waits on the person for (open approvals, a dialog), reported by its object to the directory
// that lists it, so the cockpit's list, rail badges and "waiting for you" count see sessions it is not watching.

export interface SessionAttention {
  readonly pendingApprovalCount: number;
  readonly awaitingInput: boolean;
}

const MAX_COUNT = 10_000;

/** One additive table per directory, so existing session rows need no migration. */
export function createSessionAttentionTable(sql: SqlStorage, table: string): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${table} (session TEXT PRIMARY KEY, approvals INTEGER NOT NULL, awaiting INTEGER NOT NULL)`,
  );
}

/** Validates an RPC payload; a session with nothing pending keeps no row. */
export function writeSessionAttention(
  sql: SqlStorage,
  table: string,
  sessionId: string,
  state: SessionAttention,
): void {
  const count = state.pendingApprovalCount;
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_COUNT || typeof state.awaitingInput !== 'boolean')
    throw new Error('Invalid session attention');
  if (count === 0 && !state.awaitingInput) sql.exec(`DELETE FROM ${table} WHERE session=?`, sessionId);
  else
    sql.exec(
      `INSERT OR REPLACE INTO ${table} (session, approvals, awaiting) VALUES (?, ?, ?)`,
      sessionId,
      count,
      state.awaitingInput ? 1 : 0,
    );
}

/** One stored row: the open approvals and 1 while a dialog waits. */
export type SessionAttentionRow = { approvals: number; awaiting: number };

/** The summary fields the cockpit reads: `pendingApprovalCount` only when some are open, as the Node hub sends it. */
export function sessionAttentionFields(row: { approvals?: unknown; awaiting?: unknown } | undefined) {
  const approvals = typeof row?.approvals === 'number' ? row.approvals : 0;
  return { awaitingInput: row?.awaiting === 1, ...(approvals > 0 ? { pendingApprovalCount: approvals } : {}) };
}

/**
 * Sends a session's attention whenever it changes, in order. A failed send is reported and forgotten, so the next
 * change (or the next boot's first event) sends the whole state again.
 */
export function sessionAttentionReporter(
  send: (state: SessionAttention) => Promise<void>,
  onError: (error: unknown) => void,
): (session: { readonly pendingApprovalCount?: number; readonly awaitingInput?: boolean }) => void {
  let sent: string | undefined;
  let queue = Promise.resolve();
  return (session) => {
    const state = {
      pendingApprovalCount: session.pendingApprovalCount ?? 0,
      awaitingInput: session.awaitingInput === true,
    };
    const key = `${state.pendingApprovalCount}:${state.awaitingInput}`;
    if (key === sent) return;
    sent = key;
    queue = queue.then(() =>
      send(state).catch((error: unknown) => {
        if (sent === key) sent = undefined;
        onError(error);
      }),
    );
  };
}

/**
 * Merges live owner-session child approval counts into `readExecutionState` without turning
 * an unknown approval count into zero. Non-owner sessions pass through the hub's own live state.
 */
export function mergeChildApprovalCount<
  T extends { readonly awaitingInput?: boolean; readonly pendingApprovalCount?: number },
>(state: T, isOwner: boolean, childApprovals: number | undefined): T {
  if (!isOwner) return state;
  const own =
    typeof state.pendingApprovalCount === 'number' &&
    Number.isSafeInteger(state.pendingApprovalCount) &&
    state.pendingApprovalCount >= 0
      ? state.pendingApprovalCount
      : undefined;
  const child =
    typeof childApprovals === 'number' && Number.isSafeInteger(childApprovals) && childApprovals >= 0
      ? childApprovals
      : undefined;
  if (own !== undefined && child !== undefined) return { ...state, pendingApprovalCount: own + child };
  const knownPositive = (own ?? 0) + (child ?? 0);
  if (knownPositive > 0) return { ...state, pendingApprovalCount: knownPositive };
  const { pendingApprovalCount: _omitted, ...rest } = state;
  return rest as T;
}
