import type {
  RegistryErrorCode,
  RegistryPortLease,
  RegistryProcessLease,
  RegistryRuntimeLock,
} from '@agimon-ai/po-contract/registry';

import { sha256 } from '../runtimeIdentity';
import type { HostRegistriesOptions, LeaseRef, RegistryLeaseTransaction } from './type';

export function fail(code: RegistryErrorCode = 'PO_REGISTRY_STALE_LEASE'): never {
  throw Object.assign(new Error(code), { code });
}
export function conflict(): never {
  return fail('PO_REGISTRY_CONFLICT');
}
export function matches(row: LeaseRef, ref: LeaseRef) {
  return row.leaseId === ref.leaseId && row.generation === ref.generation;
}
export function reference({ leaseId, generation }: LeaseRef) {
  return { leaseId, generation };
}
export function key(owner: string, resource: string) {
  return sha256(JSON.stringify([owner, resource]));
}

export type Owner = { ownerKind: string; ownerId: string };
type Binding = RegistryPortLease | RegistryRuntimeLock;
type Registration = {
  pid: number;
  token: string;
  processStartId?: string;
  commandSummary?: string;
  metadata?: Record<string, unknown>;
  claim?: LeaseRef & { claimToken?: string };
  provisional?: boolean;
};

/** All probes run between transactions. A dead snapshot authorizes deleting that exact identity only. */
export function leaseOperations(options: HostRegistriesOptions) {
  const { os, now = Date.now } = options;
  const transaction = <T>(fn: (tx: RegistryLeaseTransaction) => Promise<T>) => options.store.transaction(fn);
  async function reconcile(row: RegistryProcessLease) {
    if (await os.isAlive(row)) return true;
    await transaction((tx) => tx.deleteProcess(row));
    return false;
  }
  async function reconcileBinding(row: Binding) {
    if (row.processLeaseId) {
      const leaseId = row.processLeaseId;
      const process = await transaction((tx) => tx.getProcess({ leaseId }));
      if (process && (await reconcile(process))) return;
    } else if (row.expiresAt === null || row.expiresAt > now()) return;
    await transaction(async (tx) => {
      if ('port' in row) {
        const current = await tx.getPort({ leaseId: row.leaseId });
        if (
          current &&
          matches(current, row) &&
          current.state === row.state &&
          current.processLeaseId === row.processLeaseId
        )
          await tx.deletePort(current);
      } else {
        const current = await tx.getLock(row.lockKey);
        if (
          current &&
          current.fencingToken === row.fencingToken &&
          current.state === row.state &&
          current.processLeaseId === row.processLeaseId
        )
          await tx.deleteLock(current);
      }
    });
  }
  async function claim(owner: Owner, resource: string, port: number, token: string) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) conflict();
    const serviceKey = key(owner.ownerId, resource);
    const existing = await transaction(async (tx) => [await tx.getPort({ serviceKey }), await tx.getPort({ port })]);
    for (const row of existing) if (row) await reconcileBinding(row);
    const claimTokenHash = sha256(token);
    const leaseId = crypto.randomUUID();
    const result = await transaction(async (tx) => {
      const previous = await tx.getPort({ serviceKey });
      if (previous) {
        if (
          previous.port !== port ||
          previous.claimTokenHash !== claimTokenHash ||
          previous.state !== 'claimed' ||
          !previous.expiresAt ||
          previous.expiresAt <= now()
        )
          conflict();
        return { ...reference(previous), port, expiresAt: previous.expiresAt };
      }
      const expiresAt = now() + 45000;
      const next: RegistryPortLease = {
        ...owner,
        authorityScope: options.store.authorityScope,
        port,
        serviceKey,
        leaseId,
        generation: 1,
        state: 'claimed',
        claimTokenHash,
        expiresAt,
        processLeaseId: null,
      };
      if (!(await tx.putPort(next, null))) conflict();
      return { ...reference(next), port, expiresAt };
    });
    try {
      if (!(await os.probePort(port))) conflict();
      if (result.expiresAt <= now()) fail();
      return result;
    } catch (error) {
      await transaction(async (tx) => {
        const current = await tx.getPort({ port });
        if (current && matches(current, result) && current.state === 'claimed') await tx.deletePort(current);
      });
      throw error;
    }
  }
  async function register(owner: Owner, resource: string, input: Registration) {
    const resourceKey = key(owner.ownerId, resource);
    const { pid, claim } = input;
    if (!Number.isInteger(pid) || pid < 1) fail();
    const previous = await transaction((tx) => tx.getProcess({ resourceKey }));
    if (previous) await reconcile(previous);
    const processStartId = await os.processStartId(pid);
    if (!processStartId || (input.processStartId !== undefined && processStartId !== input.processStartId)) fail();
    const group = await os.processGroup(pid);
    if (!(await os.isAlive({ pid, processStartId }))) fail();
    const leaseTokenHash = sha256(input.token);
    const next: RegistryProcessLease = {
      ...owner,
      authorityScope: options.store.authorityScope,
      resourceKey,
      leaseId: crypto.randomUUID(),
      generation: 1,
      pid,
      processStartId,
      leaseTokenHash,
      pgid: group?.pgid ?? null,
      isGroupLeader: group?.isGroupLeader === true && group.pgid === pid,
      commandSummary: input.commandSummary ?? '',
      metadata: { resource, details: input.metadata, provisional: !!input.provisional },
      state: 'active',
    };
    return transaction(async (tx) => {
      const port = claim ? await tx.getPort({ leaseId: claim.leaseId }) : null;
      if (
        claim &&
        (!port ||
          !matches(port, claim) ||
          port.serviceKey !== resourceKey ||
          port.ownerId !== owner.ownerId ||
          (claim.claimToken !== undefined && port.claimTokenHash !== sha256(claim.claimToken)) ||
          (port.state === 'claimed' && (!port.expiresAt || port.expiresAt <= now())))
      )
        fail();
      const current = await tx.getProcess({ resourceKey });
      let process = next;
      if (current) {
        if (current.pid !== pid || current.processStartId !== processStartId) conflict();
        if (port?.processLeaseId === current.leaseId && current.metadata?.provisional === true && !input.provisional) {
          process = { ...next, ...reference(current) };
          if (!(await tx.putProcess(process, current))) fail();
        } else {
          if (current.leaseTokenHash !== leaseTokenHash && !input.provisional) conflict();
          process = current;
        }
      } else if (!(await tx.putProcess(next, null))) conflict();
      if (port) {
        if (port.state === 'confirmed' && port.processLeaseId !== process.leaseId) fail();
        if (
          port.state === 'claimed' &&
          !(await tx.putPort({ ...port, state: 'confirmed', processLeaseId: process.leaseId, expiresAt: null }, port))
        )
          fail();
      }
      return process;
    });
  }
  return { claim, register, transaction, reconcile, reconcileBinding, now };
}
export type LeaseOperations = ReturnType<typeof leaseOperations>;
