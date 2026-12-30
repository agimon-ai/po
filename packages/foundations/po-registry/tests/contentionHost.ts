import { createHostRegistries, type RegistryLeaseStore } from '@agimon-ai/po-core/server';

export const request = { tool: 'po-logsink', resourceKey: 'singleton', idempotencyKey: 'claim' } as const;
export function host(store: RegistryLeaseStore, now: () => number, probePort = async () => true) {
  return createHostRegistries({
    store,
    now,
    os: {
      probePort,
      processStartId: async (pid) => String(pid),
      processGroup: async () => null,
      isAlive: async () => true,
      signal: async () => false,
      health: async () => false,
    },
  }).dispatch;
}
