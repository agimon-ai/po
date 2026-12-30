import type { FederatedDirectory } from '@agimon-ai/po-core/hubChannel';

import { validId } from '../peerTransport/config';
import { createSessionDirectory, type SessionPresenceObservation } from '../sessionDirectory';

/** Supplied only after the host intersects verified identity, ownership, and host visibility. */
export interface FederatedSessionSource {
  readonly networkId: string;
  readonly hostId: string;
  readonly workspaceId: string;
  /** Binds issuer, subject, organization, grant generation and visibility version. */
  readonly generation: string;
  readonly opaqueOnly?: boolean;
  /** Caller-filtered directory.discover response from the authenticated destination. */
  read(signal: AbortSignal): Promise<unknown>;
}

function partition(source: FederatedSessionSource) {
  return JSON.stringify([
    source.networkId,
    source.hostId,
    source.workspaceId,
    source.generation,
    source.opaqueOnly === true,
  ]);
}

async function snapshot(source: FederatedSessionSource, caller: string, signal: AbortSignal) {
  const { networkId, hostId, workspaceId, generation } = source;
  if (!generation || !validId(networkId) || !validId(hostId) || !validId(workspaceId)) return [];
  const response = await source.read(signal);
  if (!response || typeof response !== 'object' || !('sessions' in response) || !Array.isArray(response.sessions))
    return [];
  // One directory per request and destination. No observations survive a grant or principal change.
  const directory = createSessionDirectory({
    authorizeDiscovery: (id) => (id === caller ? { capabilities: [] } : undefined),
  });
  const observations: SessionPresenceObservation[] = [];
  const now = Date.now();
  for (const row of response.sessions.slice(0, 256)) {
    if (!row || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 128) continue;
    const opaque = row.recipient !== undefined;
    if (opaque ? row.sessionId !== undefined : source.opaqueOnly) continue;
    const id: unknown = opaque ? row.recipient : row.sessionId;
    if (!validId(id)) continue;
    observations.push({
      hostId,
      // Opaque recipients and visible sessions can carry the same token. Keep independent slots.
      sessionId: String(observations.length),
      hostIncarnation: generation,
      sessionIncarnation: 'live',
      sequence: 1,
      observedAt: now,
      staleAfterMs: 5000,
      label: row.name,
      deliveryTarget: opaque ? 'recipient/' + id : ['mesh', networkId, hostId, workspaceId, id].join('/'),
      reachability: 'reachable',
      runtime: 'unknown',
      activity: 'unknown',
      voice: { eligible: 'unknown', readiness: 'unknown' },
    });
  }
  directory.replaceHostSnapshot(hostId, generation, observations);
  const peers = [];
  for (const entry of await directory.discover(caller)) {
    const sessionId = await directory.resolveDeliveryTarget(caller, entry.reference);
    if (entry.fresh && sessionId && entry.label) peers.push({ sessionId, name: entry.label });
  }
  return peers;
}

export function createFederatedDirectory(options: {
  sources(sessionId: string): readonly FederatedSessionSource[];
}): FederatedDirectory {
  return {
    async discover(sessionId, signal) {
      signal.throwIfAborted();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const results = await Promise.all(
        options.sources(sessionId).map(async (source) => {
          const key = partition(source);
          try {
            return { key, peers: await snapshot(source, sessionId, deadline) };
          } catch {
            // Disconnected or denied destinations contribute neither a row nor an error oracle.
            return { key, peers: [] };
          }
        }),
      );
      signal.throwIfAborted();
      if (deadline.aborted) return [];
      const current = new Set(options.sources(sessionId).map(partition));
      const peers = new Map<string, { sessionId: string; name: string }>();
      for (const result of results) {
        if (current.has(result.key)) for (const peer of result.peers) peers.set(peer.sessionId, peer);
      }
      return [...peers.values()];
    },
  };
}
