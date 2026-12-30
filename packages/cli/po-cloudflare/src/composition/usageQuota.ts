// Metered Cloudflare usage (Browser Rendering, Computer containers), kept by whichever object owns the sessions'
// bill: the org's PoNetworkObject in signed-in mode, or PoOwnerObject in owner mode (the one owner of a
// self-hosted Worker, or the org's owner on the hosted service, where the gateway points PO_OWNER at it).
import type { PoWorkerEnv } from './poSessionObject';

export type UsageKind = 'browser' | 'computer';

/**
 * Per account: seconds per UTC day (persistent resources bill their open wall time) and how many may be open at
 * once (Cloudflare's own concurrency limits are per Cloudflare account). Table names are fixed here, never input.
 */
export const USAGE_LIMITS: Readonly<
  Record<
    UsageKind,
    {
      readonly daily: number;
      readonly open: number;
      readonly usage: string;
      readonly held: string;
      /** An open row not refreshed for this long belongs to a resource Cloudflare already closed idle. */
      readonly staleMs: number;
    }
  >
> = {
  // ponytail: a browser idles out 3 minutes after its last call and nothing reports that, so its slot frees on
  // staleness. A person in a handoff longer than this holds a browser the count no longer sees.
  browser: { daily: 3600, open: 2, usage: 'cloud_browser_usage', held: 'cloud_browser_open', staleMs: 5 * 60_000 },
  computer: { daily: 7200, open: 2, usage: 'cloud_computer_usage', held: 'cloud_computer_open', staleMs: 20 * 60_000 },
};
/** One call charges at most this much, so a bad caller cannot spend a day at once. */
const MAX_CHARGE_SECONDS = 3600;
const MAX_SESSION_ID_CHARS = 200;

export interface UsageTotal {
  readonly used: number;
  readonly limit: number;
}

export interface UsageSlot {
  readonly ok: boolean;
  readonly open: number;
  readonly limit: number;
}

/** A retryable, account-side reservation of a container slot and paid wall time. */
export interface ComputerReservation extends UsageTotal {
  readonly ok: boolean;
  readonly reason?: 'slot' | 'daily' | 'expired';
  readonly open: number;
  readonly openLimit: number;
  readonly paidUntil: number;
}

/** Call inside the account object's transactionSync. No read/charge RPC gap is exposed to sessions. */
export function reserveComputerUsage(
  sql: SqlStorage,
  sessionId: string,
  requestId: string,
  until: number,
  now = Date.now(),
): ComputerReservation {
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    sessionId.length > MAX_SESSION_ID_CHARS ||
    typeof requestId !== 'string' ||
    !requestId ||
    requestId.length > MAX_SESSION_ID_CHARS ||
    !Number.isSafeInteger(until)
  )
    throw new Error('Invalid computer reservation');
  const previous = sql
    .exec<{ requested_until: number; result: string }>(
      `SELECT requested_until,result FROM cloud_computer_reservations WHERE session=? AND request=?`,
      sessionId,
      requestId,
    )
    .toArray()[0];
  if (previous) {
    if (previous.requested_until !== until) throw new Error('Computer reservation request changed');
    return JSON.parse(previous.result) as ComputerReservation;
  }
  const total = chargeUsageSeconds(sql, 'computer', 0, now);
  const slots = openUsageSlots(sql, 'computer', now);
  const holding = sql.exec(`SELECT 1 FROM cloud_computer_open WHERE session=?`, sessionId).toArray().length > 0;
  const midnight = (Math.floor(now / 86_400_000) + 1) * 86_400_000;
  // Never prepay tomorrow from today's allowance, or more than five minutes at once.
  const paidUntil = Math.min(until, now + 5 * 60_000, midnight);
  const paid =
    sql
      .exec<{ paid: number | null }>(
        `SELECT MAX(paid_until) AS paid FROM cloud_computer_reservations WHERE session=?`,
        sessionId,
      )
      .toArray()[0]?.paid ?? 0;
  const seconds = Math.max(0, Math.ceil((paidUntil - Math.max(now, paid)) / 1000));
  const reason =
    paidUntil <= now
      ? 'expired'
      : !holding && !slots.ok
        ? 'slot'
        : total.used + seconds > total.limit
          ? 'daily'
          : undefined;
  const result: ComputerReservation = reason
    ? { ...total, ok: false, reason, open: slots.open, openLimit: slots.limit, paidUntil: 0 }
    : {
        ...chargeUsageSeconds(sql, 'computer', seconds, now),
        ok: true,
        open: holdUsageSlot(sql, 'computer', sessionId, true, now).open,
        openLimit: slots.limit,
        paidUntil: Math.max(paid, paidUntil),
      };
  sql.exec(
    `INSERT INTO cloud_computer_reservations (session,request,requested_until,paid_until,result) VALUES (?,?,?,?,?)`,
    sessionId,
    requestId,
    until,
    result.paidUntil,
    JSON.stringify(result),
  );
  // Old requests have expired targets, so replaying one after pruning can never charge again.
  sql.exec(`DELETE FROM cloud_computer_reservations WHERE requested_until<?`, now - 2 * 3600_000);
  return result;
}

export interface ComputerUsageAccount extends UsageAccount {
  reserve(requestId: string, until: number): Promise<ComputerReservation>;
}

/** Validates a kind arriving over a Durable Object binding. */
export function usageKind(value: unknown): UsageKind {
  if (value === 'browser' || value === 'computer') return value;
  throw new Error('Invalid usage kind');
}

export function createUsageTables(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS cloud_computer_reservations (
    session TEXT NOT NULL, request TEXT NOT NULL, requested_until INTEGER NOT NULL,
    paid_until INTEGER NOT NULL, result TEXT NOT NULL, PRIMARY KEY(session,request))`);
  sql.exec('CREATE INDEX IF NOT EXISTS cloud_reservation_expiry ON cloud_computer_reservations(requested_until)');
  sql.exec('CREATE INDEX IF NOT EXISTS cloud_reservation_paid ON cloud_computer_reservations(session, paid_until)');
  for (const { usage, held } of Object.values(USAGE_LIMITS)) {
    sql.exec(`CREATE TABLE IF NOT EXISTS ${usage} (day TEXT PRIMARY KEY, seconds INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS ${held} (session TEXT PRIMARY KEY, refreshed INTEGER NOT NULL)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS ${held}_refreshed ON ${held}(refreshed)`);
  }
}

export function clearUsage(sql: SqlStorage): void {
  sql.exec(`DELETE FROM cloud_computer_reservations`);
  for (const { usage, held } of Object.values(USAGE_LIMITS)) {
    sql.exec(`DELETE FROM ${usage}`);
    sql.exec(`DELETE FROM ${held}`);
  }
}

/** Adds `seconds` to the current UTC day and returns the day's total. `0` only reads. Earlier days are dropped. */
export function chargeUsageSeconds(sql: SqlStorage, kind: UsageKind, seconds: number, now = Date.now()): UsageTotal {
  const { usage, daily } = USAGE_LIMITS[usageKind(kind)];
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_CHARGE_SECONDS)
    throw new Error('Invalid usage seconds');
  const day = new Date(now).toISOString().slice(0, 10);
  sql.exec(`DELETE FROM ${usage} WHERE day<>?`, day);
  if (seconds > 0)
    sql.exec(
      `INSERT INTO ${usage} (day,seconds) VALUES (?,?) ON CONFLICT(day) DO UPDATE SET seconds=seconds+excluded.seconds`,
      day,
      seconds,
    );
  const used =
    sql.exec<{ seconds: number }>(`SELECT seconds FROM ${usage} WHERE day=?`, day).toArray()[0]?.seconds ?? 0;
  return { used, limit: daily };
}

/**
 * Records that a session holds one resource open (`open: true`, also a refresh) or closed it. Opening is refused
 * past the limit. Coalesce one minute of heartbeats, leaving four minutes for the three-minute browser * idle timeout and nineteen for the five-minute computer timeout.
 */
export function holdUsageSlot(
  sql: SqlStorage,
  kind: UsageKind,
  sessionId: string,
  open: boolean,
  now = Date.now(),
): UsageSlot {
  const { held, open: limit, staleMs } = USAGE_LIMITS[usageKind(kind)];
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > MAX_SESSION_ID_CHARS)
    throw new Error('Invalid session id');
  sql.exec(`DELETE FROM ${held} WHERE refreshed<?`, now - staleMs);
  if (!open) sql.exec(`DELETE FROM ${held} WHERE session=?`, sessionId);
  const refreshed = sql
    .exec<{ refreshed: number }>(`SELECT refreshed FROM ${held} WHERE session=?`, sessionId)
    .toArray()[0]?.refreshed;
  const count = (): number => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${held}`).toArray()[0]?.n ?? 0;
  if (open && refreshed === undefined && count() >= limit) return { ok: false, open: count(), limit };
  if (open && (refreshed === undefined || now - refreshed >= 60_000))
    sql.exec(
      `INSERT INTO ${held} (session,refreshed) VALUES (?,?) ON CONFLICT(session) DO UPDATE SET refreshed=excluded.refreshed`,
      sessionId,
      now,
    );
  return { ok: true, open: count(), limit };
}

/** How many of one kind are open now, without opening or freeing any. Stale rows go first, as in `holdUsageSlot`. */
export function openUsageSlots(sql: SqlStorage, kind: UsageKind, now = Date.now()): UsageSlot {
  const { held, open: limit, staleMs } = USAGE_LIMITS[usageKind(kind)];
  sql.exec(`DELETE FROM ${held} WHERE refreshed<?`, now - staleMs);
  const open = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${held}`).toArray()[0]?.n ?? 0;
  return { ok: open < limit, open, limit };
}
/** The account one session's usage of one kind is charged to. */
export interface UsageAccount {
  seconds(seconds: number): Promise<UsageTotal>;
  slot(open: boolean): Promise<UsageSlot>;
}

/**
 * Signed-in sessions charge their org's network object, which checks the tenant. Owner-mode sessions charge the
 * owner object: the single owner when self-hosted, the org's owner on the hosted service.
 */
export function usageAccount(
  env: Pick<PoWorkerEnv, 'PO_NETWORKS' | 'PO_OWNER'>,
  tenant: { org: string; workspaceId: string } | undefined,
  sessionId: string,
  kind: UsageKind,
): ComputerUsageAccount {
  if (tenant) {
    const network = () => env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(tenant.org));
    return {
      reserve: (requestId, until) =>
        network().sessionComputerReserve(tenant.org, tenant.workspaceId, sessionId, requestId, until),
      seconds: (seconds) => network().sessionUsageSeconds(tenant.org, tenant.workspaceId, sessionId, kind, seconds),
      slot: (open) => network().sessionUsageOpen(tenant.org, tenant.workspaceId, sessionId, kind, open),
    };
  }
  const owner = () => env.PO_OWNER.get(env.PO_OWNER.idFromName('owner'));
  return {
    reserve: (requestId, until) => owner().ownerComputerReserve(sessionId, requestId, until),
    seconds: (seconds) => owner().ownerUsageSeconds(kind, seconds),
    slot: (open) => owner().ownerUsageOpen(kind, sessionId, open),
  };
}
