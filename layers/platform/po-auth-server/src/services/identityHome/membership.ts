import type { SqliteDatabase, SqliteExecutor } from '@agimon-ai/po-persist/sqlite';
import type { FederationOrgClaims } from '@agimon-ai/po-web-security';

const hints = ['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me'] as const;
type LocationHint = (typeof hints)[number];
export interface RetiredMembership {
  org: string;
  subject: string;
  incarnation: number;
  roleRevision: number;
}
type Lease = RetiredMembership & { sessionObjectId: string };
const timestamp = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const oldMember = 'organizationId=OLD.organizationId AND subject=OLD.userId';

// A retired tuple cannot be renewed. Its lease rows are the durable ACK set, even across eviction.
function retire(operation: 'DELETE' | 'UPDATE') {
  const removed = operation === 'DELETE';
  const downgrade = removed
    ? '1'
    : "CASE WHEN (OLD.role='member' AND NEW.role IN ('admin','owner')) OR (OLD.role='admin' AND NEW.role='owner') THEN 0 ELSE 1 END";
  return `CREATE TRIGGER IF NOT EXISTS identity_membership_${operation} AFTER ${operation} ON member
    ${removed ? '' : 'WHEN NEW.role IS NOT OLD.role'} BEGIN
    SELECT RAISE(ABORT,'Missing active membership') WHERE NOT EXISTS(SELECT 1 FROM identity_org_membership_state WHERE ${oldMember} AND active=1);
    INSERT INTO identity_org_revocation(organizationId,subject,incarnation,role_revision,createdAt)
      SELECT organizationId,subject,incarnation,role_revision,${timestamp} FROM identity_org_membership_state WHERE ${oldMember};
    INSERT INTO revocation_barriers(id,state,max_lease_expires_at)
      SELECT r.id, CASE WHEN max(l.expiresAt) IS NULL THEN 'effective' ELSE 'draining' END, coalesce(max(l.expiresAt),r.createdAt)
      FROM identity_org_revocation r LEFT JOIN active_delivery_leases l ON l.organizationId=r.organizationId AND l.subject=r.subject AND l.incarnation=r.incarnation AND l.role_revision=r.role_revision AND l.expiresAt>r.createdAt
      WHERE r.id=last_insert_rowid() GROUP BY r.id;
    INSERT INTO identity_outbox(id,kind,payload,created_at,due_at)
      SELECT 'revoke-member:'||id,'revoke-member',json_object('id',id,'org',organizationId,'subject',subject,'incarnation',incarnation,'roleRevision',role_revision),createdAt,createdAt
      FROM identity_org_revocation WHERE ${oldMember} ORDER BY id DESC LIMIT 1;
    UPDATE identity_org_membership_state SET incarnation=incarnation+(${downgrade}), role_revision=role_revision+1,
      org_revocation_epoch=org_revocation_epoch+1,active=${removed ? 0 : 1} WHERE ${oldMember};
  END`;
}

export const membershipMigration = [
  `CREATE TABLE IF NOT EXISTS identity_org_placement(organizationId TEXT PRIMARY KEY,locationHint TEXT NOT NULL CHECK(locationHint IN ('${hints.join("','")}')),createdAt INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS identity_org_membership_state(organizationId TEXT NOT NULL,subject TEXT NOT NULL,incarnation INTEGER NOT NULL,role_revision INTEGER NOT NULL,org_revocation_epoch INTEGER NOT NULL,active INTEGER NOT NULL,PRIMARY KEY(organizationId,subject))`,
  'CREATE INDEX IF NOT EXISTS identity_membership_subject ON identity_org_membership_state(subject,active)',
  'INSERT OR IGNORE INTO identity_org_membership_state SELECT organizationId,userId,1,1,0,1 FROM member',
  `CREATE TABLE IF NOT EXISTS identity_org_revocation(id INTEGER PRIMARY KEY,organizationId TEXT NOT NULL,subject TEXT NOT NULL,incarnation INTEGER NOT NULL,role_revision INTEGER NOT NULL,createdAt INTEGER NOT NULL,UNIQUE(organizationId,subject,incarnation,role_revision))`,
  `CREATE TABLE IF NOT EXISTS active_delivery_leases(organizationId TEXT NOT NULL,subject TEXT NOT NULL,incarnation INTEGER NOT NULL,role_revision INTEGER NOT NULL,sessionObjectId TEXT NOT NULL,expiresAt INTEGER NOT NULL,PRIMARY KEY(organizationId,subject,incarnation,role_revision,sessionObjectId))`,
  'CREATE INDEX IF NOT EXISTS delivery_lease_expiry ON active_delivery_leases(expiresAt)',
  `CREATE TABLE IF NOT EXISTS revocation_barriers(id INTEGER PRIMARY KEY,state TEXT NOT NULL CHECK(state IN ('draining','effective')),max_lease_expires_at INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS draining_deadlines ON revocation_barriers(max_lease_expires_at) WHERE state='draining'",
  'CREATE INDEX IF NOT EXISTS identity_outbox_kind ON identity_outbox(kind)',
  'CREATE INDEX IF NOT EXISTS org_revocations_by_subject ON identity_org_revocation(organizationId,subject,id)',
  `CREATE TRIGGER IF NOT EXISTS identity_membership_insert AFTER INSERT ON member BEGIN
    SELECT RAISE(ABORT,'Duplicate membership') WHERE EXISTS(SELECT 1 FROM identity_org_membership_state WHERE organizationId=NEW.organizationId AND subject=NEW.userId AND active=1);
    INSERT INTO identity_org_membership_state VALUES(NEW.organizationId,NEW.userId,1,1,0,1)
    ON CONFLICT(organizationId,subject) DO UPDATE SET active=1 WHERE active=0;
  END`,
  `CREATE TRIGGER IF NOT EXISTS identity_membership_key BEFORE UPDATE ON member WHEN NEW.organizationId IS NOT OLD.organizationId OR NEW.userId IS NOT OLD.userId BEGIN SELECT RAISE(ABORT,'Cannot transfer membership'); END`,
  retire('DELETE'),
  retire('UPDATE'),
];

export async function ensureOrgLocationHint(tx: SqliteExecutor, org: string, now: number, hint?: string | null) {
  const existing = await tx.get<{ locationHint: LocationHint }>(
    'SELECT locationHint FROM identity_org_placement WHERE organizationId=?',
    org,
  );
  if (existing) return existing.locationHint;
  const locationHint = hints.find((value) => value === hint) ?? 'wnam';
  await tx.run('INSERT OR IGNORE INTO identity_org_placement VALUES(?,?,?)', org, locationHint, now);
  return locationHint;
}

export function orgClaims(tx: SqliteExecutor, subject: string, org?: string) {
  return tx.all<FederationOrgClaims & { organizationId: string }>(
    `SELECT organizationId,incarnation AS orgIncarnation,role_revision AS orgRoleRevision,org_revocation_epoch AS orgRevocationEpoch FROM identity_org_membership_state WHERE subject=? AND active=1${org === undefined ? '' : ' AND organizationId=?'}`,
    subject,
    ...(org === undefined ? [] : [org]),
  );
}

export function membershipAuthority(db: SqliteDatabase, now: () => number) {
  function orgLocationHint(org: string, hint?: string | null) {
    return db.transaction(async (tx) =>
      (await tx.get('SELECT id FROM organization WHERE id=?', org))
        ? ensureOrgLocationHint(tx, org, now(), hint)
        : null,
    );
  }
  async function state(tx: SqliteExecutor, subject: string, org: string) {
    return tx.get<{ role: string; incarnation: number; roleRevision: number; orgRevocationEpoch: number }>(
      `SELECT m.role,s.incarnation,s.role_revision AS roleRevision,s.org_revocation_epoch AS orgRevocationEpoch
       FROM identity_org_membership_state s JOIN member m ON m.organizationId=s.organizationId AND m.userId=s.subject
       JOIN user u ON u.id=s.subject JOIN organization o ON o.id=s.organizationId
       WHERE s.subject=? AND s.organizationId=? AND s.active=1 AND m.role IN ('member','admin','owner')`,
      subject,
      org,
    );
  }
  function memberAuthState(subject: string, org: string, hint?: string) {
    return db.transaction(async (tx) => {
      const member = await state(tx, subject, org);
      return member ? { ...member, locationHint: await ensureOrgLocationHint(tx, org, now(), hint) } : null;
    });
  }
  function acquireDeliveryLease({ subject, org, incarnation, roleRevision, sessionObjectId }: Lease) {
    return db.transaction(async (tx) => {
      const member = await state(tx, subject, org);
      if (!member || member.incarnation !== incarnation || member.roleRevision !== roleRevision || !sessionObjectId)
        return null;
      const start = now();
      await tx.run('DELETE FROM active_delivery_leases WHERE expiresAt<=?', start);
      const expiresAt = start + 6000;
      await tx.run(
        `INSERT INTO active_delivery_leases VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET expiresAt=max(expiresAt,excluded.expiresAt)`,
        org,
        subject,
        incarnation,
        roleRevision,
        sessionObjectId,
        expiresAt,
      );
      return { leaseTtlMs: 5000, expiresAt };
    });
  }
  return { orgLocationHint, memberAuthState, acquireDeliveryLease, renewDeliveryLease: acquireDeliveryLease };
}

export interface RevocationPorts {
  revokeSessionAccess?: (sessionObjectId: string, retired: RetiredMembership) => Promise<void>;
  revokeMember?: (retired: RetiredMembership, locationHint: LocationHint, retireData: boolean) => Promise<void>;
}

export async function deliverRevocation(
  db: SqliteDatabase,
  now: () => number,
  ports: RevocationPorts,
  payload: string,
) {
  const { id, ...retired } = JSON.parse(payload) as RetiredMembership & { id: number };
  const { org, subject, incarnation, roleRevision } = retired;
  const tuple = [org, subject, incarnation, roleRevision];
  const filter = 'organizationId=? AND subject=? AND incarnation=? AND role_revision=?';
  const leases = await db.all<{ sessionObjectId: string }>(
    `SELECT sessionObjectId FROM active_delivery_leases WHERE ${filter} AND expiresAt>?`,
    ...tuple,
    now(),
  );
  const current = await db.get<{ incarnation: number }>(
    'SELECT incarnation FROM identity_org_membership_state WHERE organizationId=? AND subject=?',
    org,
    subject,
  );
  const placement = await db.get<{ locationHint: LocationHint }>(
    'SELECT locationHint FROM identity_org_placement WHERE organizationId=?',
    org,
  );
  const cleanup = Promise.resolve()
    .then(() => ports.revokeMember?.(retired, placement?.locationHint ?? 'wnam', current?.incarnation !== incarnation))
    .then(
      () => true,
      () => false,
    );
  await Promise.allSettled(
    leases.map(async ({ sessionObjectId }) => {
      if (!ports.revokeSessionAccess) return;
      await ports.revokeSessionAccess(sessionObjectId, retired);
      await db.run(
        `DELETE FROM active_delivery_leases WHERE ${filter} AND sessionObjectId=?`,
        ...tuple,
        sessionObjectId,
      );
    }),
  );
  const effective = await db.transaction(async (tx) => {
    await tx.run(
      `UPDATE revocation_barriers SET state='effective' WHERE id=? AND (max_lease_expires_at<=? OR NOT EXISTS(SELECT 1 FROM active_delivery_leases WHERE ${filter}))`,
      id,
      now(),
      ...tuple,
    );
    return tx.get("SELECT id FROM revocation_barriers WHERE id=? AND state='effective'", id);
  });
  if (!(await cleanup) || !effective) throw new Error('Membership revocation pending');
}
