import type { RegistryProcessLease } from '@agimon-ai/po-contract/registry';

import { sha256 } from '../runtimeIdentity';
import { fail, matches, reference, type LeaseOperations } from './leases';
import type { HostRegistriesOptions, HostRegistries, LeaseRef, ScopedProcessLease } from './type';

function view(row: RegistryProcessLease): ScopedProcessLease {
  const { pid, processStartId, pgid, isGroupLeader, commandSummary } = row;
  return {
    ...reference(row),
    pid,
    processStartId,
    pgid,
    isGroupLeader,
    commandSummary,
    resourceKey: String(row.metadata?.resource),
    metadata: structuredClone(row.metadata?.details as Record<string, unknown> | undefined),
  };
}

function serviceId(caller: string, { level, workspaceId, sessionId }: Parameters<HostRegistries['forCaller']>[3]) {
  return sha256(JSON.stringify([caller, level, workspaceId, sessionId]));
}

export function projection(
  leases: LeaseOperations,
  { os, ownsProcess }: HostRegistriesOptions,
): Pick<HostRegistries, 'forCaller' | 'observeSpawn'> {
  const spawned = new Map<number, { service: string; start: Promise<string | null> }>();
  const observeSpawn: HostRegistries['observeSpawn'] = (caller, context, handle) => {
    if (ownsProcess || !handle || typeof handle !== 'object' || !('pid' in handle)) return;
    const { pid } = handle;
    if (
      typeof pid !== 'number' ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !('once' in handle) ||
      typeof handle.once !== 'function'
    )
      return;
    // Capture identity at spawn, never on demand from a package-supplied PID.
    const entry = { service: serviceId(caller, context), start: os.processStartId(pid).catch(() => null) };
    spawned.set(pid, entry);
    handle.once('exit', () => {
      if (spawned.get(pid) === entry) spawned.delete(pid);
    });
  };
  const { transaction } = leases;
  const forCaller: HostRegistries['forCaller'] = (caller, active, own, context) => {
    const { level, workspaceId, sessionId } = context;
    if (!caller || (level !== 'host' && !workspaceId) || (level === 'session' && !sessionId))
      fail('PO_REGISTRY_UNAUTHORIZED');
    const service = serviceId(caller, context);
    const invocation = crypto.randomUUID();
    const owner = (durable = false) =>
      durable ? { ownerKind: 'service', ownerId: service } : { ownerKind: 'invocation', ownerId: invocation };
    const owns = (row: { ownerId: string }) => row.ownerId === service || row.ownerId === invocation;
    const pending = new Set<Promise<LeaseRef>>();
    const releases = new Map<string, () => Promise<boolean>>();
    let disposed = false;
    function check() {
      if (disposed || !active()) fail('PO_REGISTRY_UNAUTHORIZED');
    }
    function releasePort(ref: LeaseRef) {
      return transaction(async (tx) => {
        const row = await tx.getPort({ leaseId: ref.leaseId });
        return !!row && owns(row) && matches(row, ref) && tx.deletePort(row);
      });
    }
    function releaseProcess(ref: LeaseRef) {
      return transaction(async (tx) => {
        const row = await tx.getProcess({ leaseId: ref.leaseId });
        if (!row || !owns(row) || !matches(row, ref)) return false;
        const port = row.resourceKey && (await tx.getPort({ serviceKey: row.resourceKey }));
        if (port && port.processLeaseId === row.leaseId && owns(port)) await tx.deletePort(port);
        return tx.deleteProcess(row);
      });
    }
    async function acquire<T extends LeaseRef>(
      durable: boolean | undefined,
      start: () => Promise<T>,
      release: (ref: LeaseRef) => Promise<boolean>,
    ) {
      check();
      const pendingLease = Promise.resolve()
        .then(start)
        .then((result) => {
          const ref = reference(result);
          if (!durable) releases.set(ref.leaseId, () => release(ref));
          return result;
        });
      pending.add(pendingLease);
      try {
        return await pendingLease;
      } finally {
        pending.delete(pendingLease);
      }
    }
    own(async () => {
      disposed = true;
      await Promise.allSettled(pending);
      const results = await Promise.allSettled([...releases.values()].map((release) => release()));
      const errors = results.filter((result) => result.status === 'rejected');
      if (errors.length)
        throw new AggregateError(
          errors.map((result) => result.reason),
          'Host registry cleanup failed',
        );
    });
    async function lookup(ref: LeaseRef) {
      check();
      const row = await transaction((tx) => tx.getProcess({ leaseId: ref.leaseId }));
      return row && owns(row) && matches(row, ref) ? row : null;
    }
    return {
      async claimPort({ port, resourceKey, durable }) {
        return acquire(
          durable,
          () => leases.claim(owner(durable), resourceKey, port, crypto.randomUUID()),
          releasePort,
        );
      },
      async registerProcess(input) {
        const { resourceKey, pid, processStartId, metadata, commandSummary, durable, portClaim } =
          structuredClone(input);
        return acquire(
          durable,
          async () =>
            view(
              await leases.register(owner(durable), resourceKey, {
                pid,
                processStartId,
                metadata,
                commandSummary,
                token: crypto.randomUUID(),
                claim: portClaim && reference(portClaim),
              }),
            ),
          releaseProcess,
        );
      },
      async releasePort(input) {
        check();
        const ref = reference(input);
        const released = await releasePort(ref);
        if (released) releases.delete(ref.leaseId);
        return released;
      },
      async releaseProcess(input) {
        check();
        const ref = reference(input);
        const released = await releaseProcess(ref);
        if (released) releases.delete(ref.leaseId);
        return released;
      },
      async listProcesses() {
        check();
        return (await transaction((tx) => tx.listProcesses())).filter(owns).map(view);
      },
      async processStatus(input) {
        const row = await lookup(reference(input));
        return !!row && os.isAlive(row);
      },
      async signalProcess(input, signal, group = false) {
        const row = await lookup(reference(input));
        if (!row || !['SIGTERM', 'SIGKILL', 'SIGINT'].includes(signal)) return false;
        const entry = spawned.get(row.pid);
        if (ownsProcess) {
          if (!(await ownsProcess(caller, row))) return false;
        } else if (!entry || entry.service !== service || (await entry.start) !== row.processStartId) return false;
        if (group) {
          if (!row.isGroupLeader || row.pgid !== row.pid) return false;
          const current = await os.processGroup(row.pid);
          if (!current?.isGroupLeader || current.pgid !== row.pid) return false;
        }
        if (!(await lookup(row)) || (await os.processStartId(row.pid)) !== row.processStartId) return false;
        check();
        if (!ownsProcess && spawned.get(row.pid) !== entry) return false;
        return os.signal(row, signal, group);
      },
    };
  };
  return { forCaller, observeSpawn };
}
