import type { RegistryClient } from '@agimon-ai/po-registry-client';
import { createNodeRegistryClient } from '@agimon-ai/po-registry-client/node';

import type { LogSinkConfigHost, ResolvedLogSinkInstance } from './logSinkConfig.js';

export function registry(environment: Readonly<Record<string, string | undefined>>, host?: LogSinkConfigHost) {
  if (!host) throw new Error('LogSinkConfigHost is required');
  return createNodeRegistryClient({ environment, homeDirectory: host.homedir() });
}
export async function fingerprint(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}
export async function collectorKey(instance: ResolvedLogSinkInstance) {
  return instance.scope === 'global' ? 'global' : 'local:' + (await fingerprint(instance.repositoryPath));
}
export function resource(resourceKey: string) {
  return { tool: 'po-logsink' as const, resourceKey };
}
function mutation(resourceKey: string) {
  return { ...resource(resourceKey), idempotencyKey: crypto.randomUUID() };
}
export function registryError(error: unknown) {
  return error instanceof Error && 'code' in error ? String(error.code) + ': ' + error.message : String(error);
}
interface Claim {
  port: number;
  lock: { lockToken: string; fencingToken: number };
  portClaim: { claimToken: string; leaseId: string; generation: number };
}
export async function releaseClaim(client: RegistryClient, key: string, claim: Claim) {
  try {
    await client.request('port/release', { ...mutation(key), ...claim.portClaim });
  } finally {
    await client.request('lock/release', { ...mutation(key), ...claim.lock });
  }
}
export async function acquire(client: RegistryClient, key: string, preferredPort?: number): Promise<Claim> {
  const lockToken = crypto.randomUUID();
  const { fencingToken } = await client.request('lock/acquire', { ...mutation(key), lockToken });
  const lock = { lockToken, fencingToken };
  try {
    for (let attempt = 0; ; attempt++) {
      const claimToken = crypto.randomUUID();
      const port = preferredPort ?? 4100 + Math.floor(Math.random() * 900);
      try {
        const { leaseId, generation } = await client.request('port/claim', { ...mutation(key), port, claimToken });
        return { port, lock, portClaim: { claimToken, leaseId, generation } };
      } catch (error) {
        if (preferredPort !== undefined || attempt >= 4 || (error as { code?: string }).code !== 'PO_REGISTRY_CONFLICT')
          throw error;
      }
    }
  } catch (error) {
    await client.request('lock/release', { ...mutation(key), ...lock });
    throw error;
  }
}
export async function registerProcess(client: RegistryClient, key: string, pid: number, claim?: Claim) {
  const leaseToken = crypto.randomUUID();
  const lease = await client.request('process/register', {
    ...mutation(key),
    pid,
    leaseToken,
    ...(claim ? { portClaim: claim.portClaim } : {}),
  });
  return {
    leaseToken,
    processLeaseId: lease.leaseId,
    async release() {
      await client.request('process/release', { ...mutation(key), ...lease, leaseToken });
    },
  };
}
export async function confirm(
  client: RegistryClient,
  key: string,
  pid: number,
  port: number | undefined,
  handoff?: string,
) {
  const claim: Claim = handoff ? JSON.parse(handoff) : await acquire(client, key, port);
  if (handoff && claim.port !== port) throw new Error('Collector port mismatch');
  let owner: Awaited<ReturnType<typeof registerProcess>> | undefined;
  const release = async () => {
    try {
      await releaseClaim(client, key, claim);
    } finally {
      await owner?.release();
    }
  };
  try {
    await client.request('port/confirm', { ...mutation(key), ...claim.portClaim, pid });
    owner = await registerProcess(client, key, pid, claim);
    await client.request('lock/confirm', {
      ...mutation(key),
      ...claim.lock,
      processLeaseId: owner.processLeaseId,
      leaseToken: owner.leaseToken,
    });
    return { port: claim.port, processLeaseId: owner.processLeaseId, release };
  } catch (error) {
    await release();
    throw error;
  }
}
