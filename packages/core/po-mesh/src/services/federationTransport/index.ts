import type { FederationTransport, FederationTransportPorts } from './type';

export function createFederationTransport(ports: FederationTransportPorts): FederationTransport {
  return {
    async request({ networkId, hostId }, request, signal) {
      signal.throwIfAborted();
      if (!networkId || networkId !== ports.networkId || !hostId) throw new Error('Invalid federation destination');
      if (hostId === ports.hostId) return ports.local(request, signal);
      const route = ports.route(hostId);
      if (!route) throw new Error('Federation destination unavailable');
      // Never retry on another transport: a write may already have reached its destination.
      return ports[route](hostId, request, signal);
    },
  };
}
