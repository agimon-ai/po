import type { AccountRelayPrincipal, AccountRelayScope } from '@agimon-ai/po-core/protocol';

type Reason = 'host_stopped' | 'grant_revoked' | 'device_disconnected';
type Send = (control: object) => boolean;
interface RelayTerminal {
  notificationId: string;
  reason: Reason;
  deviceAdmissionId?: string;
  linkBinding: string;
  grantEpoch: string;
  enrollmentGeneration: string;
}
export interface PendingTerminal extends RelayTerminal {
  origin: string;
  org: string;
  host: string;
}
interface GrantRecord {
  pending?: PendingTerminal[];
  version: 1;
  link: string;
  grantEpoch: string;
  enabled: boolean;
  enrollmentGeneration?: string;
  scope: AccountRelayScope;
  disconnected: string[];
}
export interface RelayGrantPorts {
  deliverTerminal?(pending: PendingTerminal): Promise<boolean>;
  now?: () => number;
  loadGrant?(): Promise<unknown>;
  saveGrant?(record: object): Promise<void>;
  onNotice?(message: string): void;
  onRevoke?(reason: Reason, deviceAdmissionId?: string): void;
}
export type RelayGrantAccess = Awaited<ReturnType<typeof createPrivateRelayGrant>>;

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && /^\S+$/u.test(value) && value !== '*';
}
function generation(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value));
}
function validScope(scope: AccountRelayScope): boolean {
  const seen = new Set<string>();
  return (
    !!scope &&
    scope.view === true &&
    typeof scope.send === 'boolean' &&
    typeof scope.start === 'boolean' &&
    typeof scope.reviewApprovals === 'boolean' &&
    Array.isArray(scope.workspaces) &&
    scope.workspaces.length > 0 &&
    scope.workspaces.every((workspace) => {
      if (!workspace || !id(workspace.workspaceId) || seen.has(workspace.workspaceId)) return false;
      seen.add(workspace.workspaceId);
      return (
        Array.isArray(workspace.sessionIds) &&
        workspace.sessionIds.every(id) &&
        new Set(workspace.sessionIds).size === workspace.sessionIds.length
      );
    })
  );
}
function validPending(item: PendingTerminal): boolean {
  return (
    !!item &&
    id(item.notificationId) &&
    id(item.origin) &&
    id(item.host) &&
    id(item.org) &&
    typeof item.linkBinding === 'string' &&
    /^[a-f0-9]{64}$/u.test(item.linkBinding) &&
    generation(item.enrollmentGeneration) &&
    typeof item.grantEpoch === 'string' &&
    /^[1-9]\d{0,19}$/u.test(item.grantEpoch) &&
    (item.reason === 'device_disconnected'
      ? id(item.deviceAdmissionId)
      : item.reason === 'host_stopped' || item.reason === 'grant_revoked')
  );
}
function validRecord(value: unknown, link: string): value is GrantRecord {
  const record = value as GrantRecord;
  return (
    record?.version === 1 &&
    record.link === link &&
    (record.pending === undefined || (Array.isArray(record.pending) && record.pending.every(validPending))) &&
    typeof record.grantEpoch === 'string' &&
    /^[1-9]\d{0,19}$/u.test(record.grantEpoch) &&
    typeof record.enabled === 'boolean' &&
    ((!record.enabled && record.enrollmentGeneration === undefined) || generation(record.enrollmentGeneration)) &&
    Array.isArray(record.disconnected) &&
    record.disconnected.every(id) &&
    validScope(record.scope)
  );
}

/** Only one durable write at a time. Withdrawal happens before queueing, never behind a slow write. */
export async function createPrivateRelayGrant(
  ports: RelayGrantPorts,
  binding: () => string | undefined,
  identity: () => { origin: string; subject: string; org: string; host: string } | undefined,
) {
  let record: GrantRecord | undefined;
  const initial = binding();
  if (initial || ports.deliverTerminal) {
    try {
      const raw = (await ports.loadGrant?.()) as GrantRecord | undefined;
      // An interrupted first connection cannot restore consent, but may carry an earlier link's notices.
      const saved = raw?.pending?.length && raw.enrollmentGeneration === undefined ? { ...raw, enabled: false } : raw;
      // Unlink may remove the credentials before a stop is acknowledged.
      const savedLink = saved?.link;
      if (savedLink && validRecord(saved, savedLink) && (initial === savedLink || saved.pending?.length))
        record = saved;
    } catch {
      /* Unreadable consent is not authority. The link remains recoverable. */
    }
    if (initial && record?.link !== initial)
      ports.onNotice?.('Po Cloud is linked. Review session access on this computer to enable remote access.');
  }
  let epoch = record && record.link === initial ? record.grantEpoch : '0';
  let tail = Promise.resolve();
  let channel: Send | undefined;
  const devices = new Set<string>();
  const disconnected = new Set(record?.disconnected);
  const enqueue = <T>(run: () => Promise<T>) => {
    const job = tail.then(run);
    tail = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  };
  const save = async (next: GrantRecord) => {
    if (!ports.saveGrant) throw new Error('Remote access storage unavailable.');
    await ports.saveGrant(next);
  };
  const attempts = new Map<string, number>();
  const acknowledge = (notificationId: string) =>
    enqueue(async () => {
      if (!record?.pending?.some((item) => item.notificationId === notificationId)) return;
      const next = { ...record, pending: record.pending.filter((item) => item.notificationId !== notificationId) };
      await save(next);
      record = next;
      attempts.delete(notificationId);
    });
  // One short-lived proof socket at a time. Keep exhausted notices durable for the next restart.
  let delivering = false;
  const retry = () => {
    const deliver = ports.deliverTerminal?.bind(ports);
    if (!deliver || delivering || !record?.pending?.length) return;
    const next = record.pending
      .toSorted((a, b) => (attempts.get(a.notificationId) ?? 0) - (attempts.get(b.notificationId) ?? 0))
      .find((item) => (attempts.get(item.notificationId) ?? 0) < 5);
    if (!next) return;
    delivering = true;
    const key = next.notificationId;
    const count = attempts.get(key) ?? 0;
    const timer = setTimeout(
      async () => {
        try {
          if (record?.pending?.some((item) => item.notificationId === key)) {
            attempts.set(key, count + 1);
            if (await deliver(next)) await acknowledge(key);
          }
        } catch {
          ports.onNotice?.(`Po Cloud revocation delivery or acknowledgement failed on attempt ${count + 1}.`);
        } finally {
          if (attempts.get(key) === 5)
            ports.onNotice?.('Po Cloud revocation notification is pending. Will retry on restart.');
          delivering = false;
          retry();
        }
      },
      1000 * 2 ** count,
    );
    timer.unref?.();
  };
  retry();
  // The live epoch can move ahead of the persisted record during a write or after a failed save.
  const current = () => (record?.link === binding() && record?.grantEpoch === epoch ? record : undefined);
  const enabled = () => {
    const grant = current();
    return grant?.enabled ? grant : undefined;
  };
  const match = (p: AccountRelayPrincipal) => {
    const active = enabled();
    const link = identity();
    if (
      channel &&
      active &&
      link &&
      p.protocolVersion === 1 &&
      p.issuer === link.origin &&
      p.subject === link.subject &&
      p.hostId === link.host &&
      p.org === link.org &&
      p.linkBinding === active.link &&
      p.grantEpoch === active.grantEpoch &&
      active.enrollmentGeneration &&
      p.enrollmentGeneration === active.enrollmentGeneration &&
      id(p.deviceAdmissionId) &&
      !disconnected.has(p.deviceAdmissionId)
    )
      return active.scope;
    return undefined;
  };
  const scope = (p: AccountRelayPrincipal) => (devices.has(p.deviceAdmissionId) ? match(p) : undefined);
  const advertise = (active: GrantRecord, send: Send) =>
    send({
      type: 'scope',
      protocolVersion: 1,
      linkBinding: active.link,
      grantEpoch: active.grantEpoch,
      authorizedCount: active.scope.workspaces.reduce((sum, w) => sum + w.sessionIds.length, 0),
    });
  const revoke = (reason: Reason, deviceAdmissionId?: string) => {
    if (deviceAdmissionId) devices.delete(deviceAdmissionId);
    else devices.clear();
    ports.onRevoke?.(reason, deviceAdmissionId);
    const target = identity();
    if (!target || !record?.enrollmentGeneration || record.link !== binding()) return undefined;
    const notice: RelayTerminal = {
      notificationId: crypto.randomUUID(),
      reason,
      linkBinding: record.link,
      grantEpoch: record.grantEpoch,
      enrollmentGeneration: record.enrollmentGeneration,
      ...(deviceAdmissionId ? { deviceAdmissionId } : {}),
    };
    channel?.({ type: 'closing', ...notice });
    return { ...notice, origin: target.origin, org: target.org, host: target.host };
  };
  const pending = (notice?: PendingTerminal) => {
    const queue = record?.pending ?? [];
    return notice ? [...queue, notice] : queue;
  };
  const advance = () => {
    // A replacement after recovery from a corrupt record must not restart at the first epoch.
    const now = BigInt((ports.now ?? Date.now)());
    epoch = String(now > BigInt(epoch) ? now : BigInt(epoch) + 1n);
    return epoch;
  };
  return {
    scope,
    acknowledge(notificationId: string) {
      void acknowledge(notificationId).catch(() => ports.onNotice?.('Could not save Po Cloud acknowledgement.'));
    },
    snapshot: () => ({
      link: binding(),
      grantEpoch: epoch,
      enabled: !!enabled(),
      scope: structuredClone(current()?.scope),
      reviewRequired: !!binding() && !enabled(),
    }),
    intent: () => {
      const active = enabled();
      return active?.enrollmentGeneration ? { link: active.link, grantEpoch: active.grantEpoch } : undefined;
    },
    async confirm(link: string, expectedEpoch: string, selection: AccountRelayScope) {
      const reviewed = structuredClone(selection);
      if (!link || link !== binding() || epoch !== expectedEpoch || !validScope(reviewed))
        throw new Error('Review the current session selection before enabling remote access.');
      const previous = record?.link === link ? record : undefined;
      if (!previous) disconnected.clear();
      const grantEpoch = advance();
      const notice = previous?.enabled ? revoke('grant_revoked') : undefined;
      await enqueue(async () => {
        if (epoch !== grantEpoch || binding() !== link) throw new Error('Remote access review expired.');
        const next: GrantRecord = {
          version: 1,
          link,
          grantEpoch,
          enabled: true,
          pending: pending(notice),
          scope: reviewed,
          disconnected: [...disconnected],
          ...(previous?.enrollmentGeneration ? { enrollmentGeneration: previous.enrollmentGeneration } : {}),
        };
        await save(next);
        record = next;
        retry();
        if (epoch !== grantEpoch || binding() !== link) throw new Error('Remote access review expired.');
        if (channel && !advertise(next, channel)) {
          const failedEpoch = advance();
          const failed = revoke('grant_revoked');
          record = { ...next, enabled: false, grantEpoch: failedEpoch, pending: pending(failed) };
          await save(record);
          retry();
          throw new Error('Reconnect to Po Cloud to apply remote access.');
        }
      });
      return grantEpoch;
    },
    async stop() {
      const link = binding();
      const grantEpoch = advance();
      const notice = revoke('host_stopped');
      channel = undefined;
      await enqueue(async () => {
        if (!record || record.link !== link) return;
        record = { ...record, enabled: false, grantEpoch, pending: pending(notice), disconnected: [...disconnected] };
        await save(record);
        retry();
      });
    },
    include(p: AccountRelayPrincipal, workspaceId: string, sessionId: string) {
      return enqueue(async () => {
        const active = enabled();
        const allowed = scope(p);
        const workspace = allowed?.workspaces.find((w) => w.workspaceId === workspaceId);
        if (!active || !allowed?.start || !workspace || !id(sessionId)) return false;
        if (workspace.sessionIds.includes(sessionId)) return true;
        const next = {
          ...active,
          scope: {
            ...allowed,
            workspaces: allowed.workspaces.map((w) =>
              w === workspace ? { workspaceId, sessionIds: [...w.sessionIds, sessionId] } : w,
            ),
          },
        };
        await save(next);
        if (!scope(p)) {
          await save(active);
          return false;
        }
        record = next;
        if (channel) advertise(next, channel);
        return true;
      });
    },
    devices: () => [...devices].map((deviceAdmissionId) => ({ deviceAdmissionId })),
    admit(p: AccountRelayPrincipal) {
      if (!match(p)) return false;
      devices.add(p.deviceAdmissionId);
      return true;
    },
    async disconnect(deviceAdmissionId: string) {
      if (!devices.has(deviceAdmissionId)) throw new Error('This device is not connected.');
      disconnected.add(deviceAdmissionId);
      const notice = revoke('device_disconnected', deviceAdmissionId);
      await enqueue(async () => {
        if (!record) return;
        record = { ...record, pending: pending(notice), disconnected: [...disconnected] };
        await save(record);
        retry();
      });
    },
    // Legacy links lack a generation. Pin the first broker-attested generation before advertising any scope.
    attach(enrollment: string, send: Send) {
      return enqueue(async () => {
        const active = enabled();
        if (!active || !generation(enrollment)) return false;
        if (active.enrollmentGeneration && active.enrollmentGeneration !== enrollment) {
          const grantEpoch = advance();
          revoke('grant_revoked');
          record = { ...active, grantEpoch, enabled: false };
          ports.onNotice?.('Po Cloud enrollment changed. Relink this computer and review session access.');
          await save(record);
          return false;
        }
        if (!active.enrollmentGeneration) {
          const pinned = { ...active, enrollmentGeneration: enrollment };
          await save(pinned);
          if (active !== enabled()) return false;
          record = pinned;
        }
        if (!advertise(active, send)) return false;
        channel = send;
        return true;
      });
    },
    detach(send: Send) {
      if (channel !== send) return;
      channel = undefined;
      devices.clear();
    },
  };
}
