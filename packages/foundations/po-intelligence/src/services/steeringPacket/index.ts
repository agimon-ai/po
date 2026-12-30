import type { SteeringPacket } from '@agimon-ai/po-core/intelligence';

import type { SteeringPacketCache, SteeringPacketCacheKey } from './types';

export {
  assembleSteeringPacket,
  createSteeringPacketAssembler,
  DEFAULT_STEERING_PACKET_BUDGET,
  estimateSteeringPacketTokens,
  measureSteeringPacket,
} from './assembler';
export type {
  SteeringPacketAssembler,
  SteeringPacketAssemblyInput,
  SteeringPacketAssemblyMeta,
  SteeringPacketAssemblyResult,
  SteeringPacketBudget,
  SteeringPacketCache,
  SteeringPacketCacheKey,
  SteeringPacketDropReason,
  SteeringPacketSize,
} from './types';

interface CachedPacket {
  readonly key: SteeringPacketCacheKey;
  readonly packet: SteeringPacket;
  readonly contributors: ReadonlySet<string>;
}

function serializeCacheKey(key: SteeringPacketCacheKey): string {
  return JSON.stringify([key.sessionGeneration, key.partitionKey, key.authorityFingerprint]);
}

function contributorsInPacket(packet: SteeringPacket): Set<string> {
  const contributors = new Set<string>();
  const addItems = (items: readonly { readonly provenance: { readonly contributorId: string } }[]): void => {
    for (const item of items) {
      contributors.add(item.provenance.contributorId);
    }
  };
  addItems(packet.directions);
  addItems(packet.signals);
  addItems(packet.guidance);
  addItems(packet.opportunities);
  addItems(packet.suppressions);
  for (const inspection of packet.inspections) {
    contributors.add(inspection.contributorId);
  }
  for (const degraded of packet.degradedContributors) {
    contributors.add(degraded.source);
  }
  return contributors;
}

/**
 * In-memory partitioned snapshot cache that clears affected SteeringPackets immediately
 * when a contributing plugin is disposed, reloaded, or the authority partition changes.
 */
export function createSteeringPacketCache(): SteeringPacketCache {
  const entries = new Map<string, CachedPacket>();

  return {
    get(key) {
      return entries.get(serializeCacheKey(key))?.packet;
    },
    set(key, packet) {
      entries.set(serializeCacheKey(key), {
        key: { ...key },
        packet,
        contributors: contributorsInPacket(packet),
      });
    },
    clearContributor(contributorId) {
      for (const [id, entry] of entries) {
        if (entry.contributors.has(contributorId)) {
          entries.delete(id);
        }
      }
    },
    clearGeneration(sessionGeneration) {
      for (const [id, entry] of entries) {
        if (entry.key.sessionGeneration === sessionGeneration) {
          entries.delete(id);
        }
      }
    },
    clearPartition(partitionKey) {
      for (const [id, entry] of entries) {
        if (entry.key.partitionKey === partitionKey) {
          entries.delete(id);
        }
      }
    },
    clearAll() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
