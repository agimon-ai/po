import type {
  RegistryPortLease as Port,
  RegistryProcessLease as Process,
  RegistryRuntimeLock as Lock,
} from '@agimon-ai/po-contract/registry';
import type { RegistryLeaseTransaction } from '@agimon-ai/po-core/server';
import { and, eq } from 'drizzle-orm';

import type { Row, Storage } from './storage';

function processLease(row: Row<'processes'>): Process {
  return {
    ...row,
    state: row.state as Process['state'],
    isGroupLeader: Boolean(row.isGroupLeader),
    metadata: row.metadata === null ? undefined : JSON.parse(row.metadata),
  };
}
export function leaseTransaction(db: Storage, authorityScope: string): RegistryLeaseTransaction {
  const { ports: p, processes: r, runtimeLocks: l, fences: f } = db.tables;
  const ports = eq(p.authorityScope, authorityScope),
    processes = eq(r.authorityScope, authorityScope),
    locks = eq(l.authorityScope, authorityScope);
  const portFence = (v: Port) =>
    and(
      ports,
      eq(p.leaseId, v.leaseId),
      eq(p.generation, v.generation),
      eq(p.state, v.state),
      eq(p.claimTokenHash, v.claimTokenHash),
    );
  const processFence = (v: Process) =>
    and(
      processes,
      eq(r.leaseId, v.leaseId),
      eq(r.generation, v.generation),
      eq(r.state, v.state),
      eq(r.leaseTokenHash, v.leaseTokenHash),
    );
  const lockFence = (v: Lock) =>
    and(
      locks,
      eq(l.lockKey, v.lockKey),
      eq(l.fencingToken, v.fencingToken),
      eq(l.state, v.state),
      eq(l.lockTokenHash, v.lockTokenHash),
    );
  const local = (v: Port | Process | Lock) => v.authorityScope === authorityScope;
  return {
    async getPort(key) {
      const [row] = await db.ports.select(
        and(
          ports,
          'port' in key
            ? eq(p.port, key.port)
            : 'leaseId' in key
              ? eq(p.leaseId, key.leaseId)
              : eq(p.serviceKey, key.serviceKey),
        ),
      );
      return row
        ? {
            ...row,
            state: row.state as Port['state'],
            metadata: row.metadata === null ? undefined : JSON.parse(row.metadata),
          }
        : null;
    },
    async getProcess(key) {
      const [row] = await db.processes.select(
        and(processes, 'leaseId' in key ? eq(r.leaseId, key.leaseId) : eq(r.resourceKey, key.resourceKey)),
      );
      return row ? processLease(row) : null;
    },
    async getLock(key) {
      const [row] = await db.runtimeLocks.select(and(locks, eq(l.lockKey, key)));
      return row ? { ...row, state: row.state as Lock['state'] } : null;
    },
    listProcesses: async () => (await db.processes.select(processes)).map(processLease),
    async putPort(next, previous) {
      const row = { ...next, metadata: JSON.stringify(next.metadata) ?? null };
      return (
        local(next) && (previous ? local(previous) && db.ports.update(row, portFence(previous)) : db.ports.insert(row))
      );
    },
    async putProcess(next, previous) {
      const row = {
        ...next,
        metadata: JSON.stringify(next.metadata) ?? null,
        isGroupLeader: Number(next.isGroupLeader),
      };
      return (
        local(next) &&
        (previous ? local(previous) && db.processes.update(row, processFence(previous)) : db.processes.insert(row))
      );
    },
    async putLock(next, previous) {
      return (
        local(next) &&
        (previous ? local(previous) && db.runtimeLocks.update(next, lockFence(previous)) : db.runtimeLocks.insert(next))
      );
    },
    deletePort: async (v) => local(v) && db.ports.remove(portFence(v)),
    deleteProcess: async (v) => local(v) && db.processes.remove(processFence(v)),
    deleteLock: async (v) => local(v) && db.runtimeLocks.remove(lockFence(v)),
    async nextFence(lockKey) {
      // Separate counter survives release. The enclosing transaction locks the existing row.
      const key = and(eq(f.authorityScope, authorityScope), eq(f.lockKey, lockKey));
      if (await db.fences.insert({ authorityScope, lockKey, fencingToken: 1 })) return 1;
      const [previous] = await db.fences.select(key);
      const fencingToken = previous.fencingToken + 1;
      if (
        !Number.isSafeInteger(fencingToken) ||
        !(await db.fences.update({ ...previous, fencingToken }, and(key, eq(f.fencingToken, previous.fencingToken))))
      )
        throw new Error('Registry lock fence could not advance');
      return fencingToken;
    },
  };
}
