import type {
  RegistryOsCapabilities,
  RegistryPortLease,
  RegistryProcessLease,
  RegistryRuntimeLock,
} from '@agimon-ai/po-contract/registry';
import { describe, expect, it, vi } from 'vitest';

import { createHostRegistries } from '../../../src/services/hostRegistries';
import type { RegistryLeaseStore, RegistryLeaseTransaction } from '../../../src/services/hostRegistries/type';

function fixture(owned: boolean | null = true) {
  const ports = new Set<RegistryPortLease>();
  const processes = new Set<RegistryProcessLease>();
  const locks = new Set<RegistryRuntimeLock>();
  let fence = 0,
    time = 1000,
    depth = 0;
  const put = async <T>(rows: Set<T>, next: T, old: T | null) => {
    if (old && !rows.delete(old)) return false;
    rows.add(next);
    return true;
  };
  const tx: RegistryLeaseTransaction = {
    getPort: async (key) =>
      [...ports].find((p) =>
        'port' in key
          ? p.port === key.port
          : 'leaseId' in key
            ? p.leaseId === key.leaseId
            : p.serviceKey === key.serviceKey,
      ) ?? null,
    getProcess: async (key) =>
      [...processes].find((p) => ('leaseId' in key ? p.leaseId === key.leaseId : p.resourceKey === key.resourceKey)) ??
      null,
    getLock: async (key) => [...locks].find((p) => p.lockKey === key) ?? null,
    listProcesses: async () => [...processes],
    putPort: (next, old) => put(ports, next, old),
    putProcess: (next, old) => put(processes, next, old),
    putLock: (next, old) => put(locks, next, old),
    deletePort: async (row) => ports.delete(row),
    deleteProcess: async (row) => processes.delete(row),
    deleteLock: async (row) => locks.delete(row),
    nextFence: async () => ++fence,
  };
  const store: RegistryLeaseStore = {
    authorityScope: 'test',
    async transaction(fn) {
      depth++;
      try {
        return await fn(tx);
      } finally {
        depth--;
      }
    },
  };
  const outside = () => expect(depth).toBe(0);
  const os: RegistryOsCapabilities = {
    processStartId: async () => {
      outside();
      return 'start';
    },
    isAlive: async () => {
      outside();
      return true;
    },
    processGroup: async (pid) => {
      outside();
      return { pgid: pid, isGroupLeader: true };
    },
    signal: vi.fn(async () => true),
    probePort: async () => {
      outside();
      return true;
    },
    health: async () => {
      outside();
      return true;
    },
  };
  const registry = createHostRegistries({
    store,
    os,
    ...(owned === null ? {} : { ownsProcess: async () => owned }),
    now: () => time,
  });
  function project(name: string) {
    let dispose!: () => Promise<void>;
    const service = registry.forCaller(
      name,
      () => true,
      (fn) => {
        dispose = fn;
      },
      { level: 'session', sessionId: 's', workspaceId: 'w' },
    );
    return { service, dispose };
  }
  return {
    registry,
    project,
    os,
    ports,
    processes,
    locks,
    expire: () => {
      time += 45000;
    },
  };
}
const resource = { tool: 'po-logsink', resourceKey: 'global' } as const;
const mutation = { ...resource, idempotencyKey: 'request' };
const claimToken = 'a'.repeat(32),
  leaseToken = 'b'.repeat(32),
  lockToken = 'c'.repeat(32);
const request = { ...mutation, claimToken, port: 3001 };
const stale = { code: 'PO_REGISTRY_STALE_LEASE' };
describe('host registries', () => {
  it('rejects forged owners and rolls back occupied claims', async () => {
    const { registry, os, ports } = fixture();
    const forged = { ...request, ownerId: 'other' };
    await expect(registry.dispatch('port/claim', forged)).rejects.toMatchObject({ code: 'PO_REGISTRY_UNAUTHORIZED' });
    os.probePort = async () => false;
    await expect(registry.dispatch('port/claim', request)).rejects.toMatchObject({ code: 'PO_REGISTRY_CONFLICT' });
    expect(ports.size).toBe(0);
  });
  it('reclaims after 45 seconds, fencing late confirm and release', async () => {
    const {
      registry: { dispatch },
      expire,
    } = fixture();
    const { leaseId, generation, expiresAt } = await dispatch('port/claim', request);
    expect(expiresAt).toBe(46000);
    const old = { ...mutation, claimToken, leaseId, generation };
    expire();
    await expect(dispatch('port/confirm', { ...old, pid: 42 })).rejects.toMatchObject(stale);
    expect((await dispatch('port/claim', request)).leaseId).not.toBe(leaseId);
    await expect(dispatch('port/release', old)).rejects.toMatchObject(stale);
  });
  it('requires verified registration and readiness before discovery', async () => {
    const {
      registry: { dispatch },
      os,
    } = fixture();
    const { leaseId, generation } = await dispatch('port/claim', request);
    const portClaim = { leaseId, generation, claimToken };
    await dispatch('port/confirm', { ...mutation, ...portClaim, pid: 42 });
    expect(await dispatch('lease/lookup', resource)).toEqual({ lease: null });
    const ref = await dispatch('process/register', { ...mutation, leaseToken, portClaim, pid: 42 });
    expect(await dispatch('lease/lookup', resource)).toEqual({
      lease: { processLeaseId: ref.leaseId, port: 3001, pid: 42 },
    });
    os.health = async () => false;
    expect(await dispatch('lease/lookup', resource)).toEqual({ lease: null });
    await expect(dispatch('process/release', { ...mutation, ...ref, leaseToken: claimToken })).rejects.toMatchObject(
      stale,
    );
  });
  it('preserves monotonic fences and rejects stale lock callbacks', async () => {
    const {
      registry: { dispatch },
      expire,
    } = fixture();
    const input = { ...mutation, lockToken };
    const first = await dispatch('lock/acquire', input);
    expire();
    const second = await dispatch('lock/acquire', input);
    expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
    const process = await dispatch('process/register', { ...mutation, pid: 42, leaseToken });
    const confirm = { ...input, processLeaseId: process.leaseId, leaseToken };
    await expect(dispatch('lock/confirm', { ...confirm, fencingToken: first.fencingToken })).rejects.toMatchObject(
      stale,
    );
    await dispatch('lock/confirm', { ...confirm, fencingToken: second.fencingToken });
    expire();
    await expect(dispatch('lock/acquire', input)).rejects.toMatchObject({ code: 'PO_REGISTRY_CONFLICT' });
  });
  it('drains ephemeral leases while durable leases remain isolated across generations', async () => {
    const { project, processes } = fixture();
    const { service, dispose } = project('one');
    const lease = await service.registerProcess({ resourceKey: 'daemon', pid: 7, durable: true });
    const pending = service.registerProcess({ resourceKey: 'temporary', pid: 9 });
    await dispose();
    await pending;
    expect(processes.size).toBe(1);
    await expect(service.releaseProcess(lease)).rejects.toMatchObject({ code: 'PO_REGISTRY_UNAUTHORIZED' });
    expect(await project('two').service.releaseProcess(lease)).toBe(false);
    expect(await project('one').service.listProcesses()).toEqual([lease]);
  });
  it('requires the observed caller, scope and start identity without an ownership override', async () => {
    const { project, registry, os } = fixture(null);
    const { service } = project('one');
    const context = { level: 'session', sessionId: 's', workspaceId: 'w' } as const;
    const lease = await service.registerProcess({ resourceKey: 'daemon', pid: 7 });
    const handle = { pid: 7, once: vi.fn() };
    registry.observeSpawn!('two', context, handle);
    expect(await service.signalProcess(lease, 'SIGTERM')).toBe(false);
    registry.observeSpawn!('one', { ...context, sessionId: 'other' }, handle);
    expect(await service.signalProcess(lease, 'SIGTERM')).toBe(false);
    const current = os.processStartId;
    os.processStartId = async () => 'other-start';
    registry.observeSpawn!('one', context, handle);
    os.processStartId = current;
    expect(await service.signalProcess(lease, 'SIGTERM')).toBe(false);
    expect(os.signal).not.toHaveBeenCalled();
  });
  it('never signals on PID reuse or unverified leadership; unavailable probes preserve leases', async () => {
    const { project, os, processes } = fixture();
    const { service } = project('one');
    const lease = await service.registerProcess({ resourceKey: 'daemon', pid: 7 });
    os.processGroup = async () => null;
    expect(await service.signalProcess(lease, 'SIGTERM', true)).toBe(false);
    os.processStartId = async () => 'reused';
    expect(await service.signalProcess(lease, 'SIGTERM')).toBe(false);
    expect(os.signal).not.toHaveBeenCalled();
    os.isAlive = async () => {
      throw new Error('PO_OS_CAPABILITY_UNAVAILABLE');
    };
    await expect(service.processStatus(lease)).rejects.toThrow('PO_OS_CAPABILITY_UNAVAILABLE');
    expect(processes.size).toBe(1);
  });
});

it('projects admitted session scope only and finalizes leases on unload', async () => {
  const { createNodePlatform } = await import('@agimon-ai/po-host-node');
  const { PoServerScope } = await import('../../../src/server/serverScope');
  const { createPoServerHost } = await import('../../../src/services/serverHost');
  const { scopePlugin } = await import('../../support/effectPlugin');
  const { PO_HOST_REGISTRIES_CONTRACT, PO_HOST_RUNTIME_CONTRACT } =
    await import('../../../src/schemas/hostServiceContracts');
  const { registry, processes, os } = fixture(null);
  let exit!: () => void;
  const platform = createNodePlatform();
  const hostRuntime = {
    ...platform.hostRuntime,
    spawnExtendedProcess: (() => ({
      pid: 42,
      once(event: string, callback: () => void) {
        if (event === 'exit') exit = callback;
      },
    })) as never,
  };
  const scope = await PoServerScope.open('session');
  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', sessionId: 's', workspaceId: 'w', cwd: '/repo', onNotice: vi.fn() },
  });
  try {
    await scope.serve({ host, platform: { ...platform, hostRuntime, hostRegistries: registry } });
    const installed = await scope.install([
      scopePlugin(
        'reader',
        async (view) => {
          const service = view.resolve(PO_HOST_REGISTRIES_CONTRACT)!;
          expect(service).not.toHaveProperty('dispatch');
          expect(service).not.toHaveProperty('forCaller');
          expect(service).not.toHaveProperty('observeSpawn');
          const lease = await service.registerProcess({ resourceKey: 'x', pid: 42 });
          expect(await service.signalProcess(lease, 'SIGTERM')).toBe(false);
          view.resolve(PO_HOST_RUNTIME_CONTRACT)!.spawnExtendedProcess!('child', [], { env: {} });
          expect(await service.signalProcess(lease, 'SIGTERM')).toBe(true);
          exit();
          expect(await service.signalProcess(lease, 'SIGTERM')).toBe(false);
          expect(os.signal).toHaveBeenCalledTimes(1);
        },
        { inject: [PO_HOST_REGISTRIES_CONTRACT, PO_HOST_RUNTIME_CONTRACT] },
      ),
    ]);
    expect(installed).toEqual(['reader']);
    expect(processes.size).toBe(1);
  } finally {
    await scope.dispose();
  }
  expect(processes.size).toBe(0);
});
it('requires host ownership before signalling a verified process group', async () => {
  for (const owned of [true, false]) {
    const { project, os } = fixture(owned);
    const { service } = project('one');
    const lease = await service.registerProcess({ resourceKey: 'daemon', pid: 7 });
    expect(await service.signalProcess(lease, 'SIGTERM', true)).toBe(owned);
    expect(os.signal).toHaveBeenCalledTimes(Number(owned));
  }
});
it('limits bridge status and browser discovery by tool and resource', async () => {
  const {
    registry: { dispatch },
    os,
  } = fixture();
  const bridge = { tool: 'po-mcp-proxy', resourceKey: 'bridge:' + 'a'.repeat(64), leaseId: 'bridgeCount' } as const;
  await dispatch('process/register', {
    ...mutation,
    tool: bridge.tool,
    resourceKey: bridge.resourceKey + ':id',
    pid: 4,
    leaseToken,
  });
  expect(await dispatch('process/status', bridge)).toEqual({ alive: true });
  expect(await dispatch('process/status', { ...bridge, resourceKey: 'bridge:' + 'b'.repeat(64) })).toEqual({
    alive: false,
  });
  const browser = { mode: 'vm', userDataDir: 'test' } as const;
  const selector = { tool: 'browse-tool', resourceKey: 'browser:test' } as const;
  const { leaseId } = await dispatch('process/register', { ...mutation, ...selector, browser, pid: 5, leaseToken });
  expect(await dispatch('browser/lookup', selector)).toEqual({ browser: { ...browser, pid: 5, leaseId } });
  os.isAlive = async () => false;
  expect(await dispatch('browser/lookup', selector)).toEqual({ browser: null });
});
