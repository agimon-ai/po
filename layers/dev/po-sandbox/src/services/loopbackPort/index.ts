import type { PoHostNetworkService } from '@agimon-ai/po-contract';

/**
 * A port free on host loopback right now, for a container to publish. Another process could take it before the
 * engine binds; the start then fails with the engine's message and the next hub start picks again.
 */
export function freeLoopbackPort(network: PoHostNetworkService): Promise<number> {
  if (network.allocateLoopbackPort === undefined) {
    return Promise.reject(new Error('Host network loopback port allocation is not available on this runtime.'));
  }
  return network.allocateLoopbackPort();
}
