import { RegistryClientError } from '@agimon-ai/po-registry-client';
import * as Effect from 'effect/Effect';

import type { ProxyHostService } from '../host';

export function resource(resourceKey: string) {
  return { tool: 'po-mcp-proxy' as const, resourceKey };
}
function mutation(resourceKey: string) {
  return { ...resource(resourceKey), idempotencyKey: crypto.randomUUID() };
}
export function httpKey(host: ProxyHostService, workspace: string) {
  return 'http:' + host.crypto.sha256Hex(workspace);
}
export function bridgeKey(host: ProxyHostService, serverId: string) {
  return 'bridge:' + host.crypto.sha256Hex(serverId);
}
export type ProcessLease = Awaited<ReturnType<typeof registerProcess>>;
export async function registerProcess({
  host,
  resourceKey,
  pid,
}: {
  host: ProxyHostService;
  resourceKey: string;
  pid: number;
}) {
  const leaseToken = crypto.randomUUID();
  const lease = await host.registry.request('process/register', {
    ...mutation(resourceKey),
    pid,
    leaseToken,
  });
  const release = { ...mutation(resourceKey), ...lease, leaseToken };
  return {
    leaseId: lease.leaseId,
    leaseToken,
    async release() {
      await host.registry.request('process/release', release);
    },
  };
}
async function acquireLock(host: ProxyHostService, key: string, timeoutMs = 0) {
  const deadline = Date.now() + timeoutMs;
  const lockToken = crypto.randomUUID();
  for (;;) {
    try {
      const { fencingToken } = await host.registry.request('lock/acquire', { ...mutation(key), lockToken });
      const fence = { lockToken, fencingToken };
      return {
        async confirm(process: ProcessLease) {
          await host.registry.request('lock/confirm', {
            ...mutation(key),
            ...fence,
            processLeaseId: process.leaseId,
            leaseToken: process.leaseToken,
          });
        },
        async release() {
          await host.registry.request('lock/release', { ...mutation(key), ...fence });
        },
      };
    } catch (error) {
      if (!(error instanceof RegistryClientError && error.code === 'PO_REGISTRY_CONFLICT') || Date.now() >= deadline)
        throw error;
      await Effect.runPromise(Effect.sleep(250));
    }
  }
}

// Serialize bridge attachment and last-bridge shutdown separately from the runtime's lifetime lock.
export async function coordinate<T>(
  host: ProxyHostService,
  workspace: string,
  timeoutMs: number,
  run: () => Promise<T>,
): Promise<T> {
  const resourceKey = 'coordination:' + host.crypto.sha256Hex(workspace);
  const lock = await acquireLock(host, resourceKey, timeoutMs);
  let owner: ProcessLease | undefined;
  try {
    owner = await registerProcess({ host, resourceKey, pid: host.process.pid });
    await lock.confirm(owner);
    return await run();
  } finally {
    try {
      await lock.release();
    } finally {
      await owner?.release();
    }
  }
}

async function claimPort(host: ProxyHostService, key: string, preferred?: number) {
  // Reject the short final bucket so each offset has exactly 65 possible samples.
  const sample = new Uint16Array(1);
  do crypto.getRandomValues(sample);
  while (sample[0] >= 65000);
  const start = Math.floor(sample[0] / 65);
  for (let attempt = 0; ; attempt++) {
    const offset = start + attempt;
    const port = preferred ?? 3000 + (offset >= 1000 ? offset - 1000 : offset);
    const claimToken = crypto.randomUUID();
    try {
      const { leaseId, generation } = await host.registry.request('port/claim', { ...mutation(key), port, claimToken });
      const portClaim = { leaseId, generation, claimToken };
      return {
        port,
        async confirm() {
          await host.registry.request('port/confirm', { ...mutation(key), ...portClaim, pid: host.process.pid });
        },
        async release() {
          await host.registry.request('port/release', { ...mutation(key), ...portClaim });
        },
      };
    } catch (error) {
      if (
        preferred !== undefined ||
        attempt >= 15 ||
        !(error instanceof RegistryClientError && error.code === 'PO_REGISTRY_CONFLICT')
      )
        throw error;
    }
  }
}
export async function acquireRuntime(host: ProxyHostService, workspace: string, preferred?: number) {
  const resourceKey = httpKey(host, workspace);
  const lock = await acquireLock(host, resourceKey);
  let port: Awaited<ReturnType<typeof claimPort>> | undefined;
  let owner: ProcessLease | undefined;
  async function release() {
    try {
      await port?.release();
    } finally {
      try {
        await lock.release();
      } finally {
        await owner?.release();
      }
    }
  }
  try {
    port = await claimPort(host, resourceKey, preferred);
    owner = await registerProcess({ host, resourceKey, pid: host.process.pid });
    const processLease = owner;
    const claim = port;
    return {
      port: port.port,
      resourceKey,
      leaseId: owner.leaseId,
      release,
      async confirm() {
        await lock.confirm(processLease);
        await claim.confirm();
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
}

export async function hasBridges(host: ProxyHostService, serverId: string) {
  const { alive } = await host.registry.request('process/status', {
    tool: 'po-mcp-proxy',
    resourceKey: bridgeKey(host, serverId),
    leaseId: 'bridgeCount',
  });
  return alive;
}
