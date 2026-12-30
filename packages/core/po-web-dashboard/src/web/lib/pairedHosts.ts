import {
  createHostPairingChannels,
  hostPairingStorageKey,
  type HostPairingGrant,
  type PairingHost,
} from './hostPairing';

export interface PairedHost {
  host: PairingHost;
  grant: HostPairingGrant;
  channels: ReturnType<typeof createHostPairingChannels>;
}
const hosts = new Map<string, PairedHost>();
const listeners = new Set<() => void>();
const generations = new Map<string, number>();
export function pairedHosts(): readonly PairedHost[] {
  return [...hosts.values()];
}
export function onPairedHostsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export async function connectPairedHost(
  host: PairingHost,
  grant: HostPairingGrant,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const generation = (generations.get(host.hostKey) ?? 0) + 1;
  generations.set(host.hostKey, generation);
  const existing = hosts.get(host.hostKey);
  if ([...hosts.values()].some((entry) => entry.host.hostKey !== host.hostKey && entry.grant.hostId === grant.hostId))
    throw new Error('This computer is already connected through another host address.');
  const channels = createHostPairingChannels(host);
  await channels.restore(grant);
  if (signal?.aborted || generations.get(host.hostKey) !== generation) {
    channels.invalidate();
    throw new Error('This host connection was cancelled.');
  }
  if ([...hosts.values()].some((entry) => entry.host.hostKey !== host.hostKey && entry.grant.hostId === grant.hostId)) {
    channels.invalidate();
    throw new Error('This computer is already connected through another host address.');
  }
  existing?.channels.invalidate();
  hosts.set(host.hostKey, { host, grant, channels });
  for (const listener of listeners) listener();
}
export function forgetPairedHost(host: PairingHost, storage?: Pick<Storage, 'removeItem'>): void {
  generations.set(host.hostKey, (generations.get(host.hostKey) ?? 0) + 1);
  const existing = hosts.get(host.hostKey);
  if (existing?.host.origin === host.origin) {
    existing.channels.invalidate();
    hosts.delete(host.hostKey);
  }
  storage?.removeItem(hostPairingStorageKey(host));
  for (const listener of listeners) listener();
}
