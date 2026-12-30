import { defineServiceContract } from '@agimon-ai/po-contract/serverContract';

import type { RelayApplicationRequest } from '../relay';

export interface HostRef {
  networkId: string;
  hostId: string;
}
/** Already authorized and signed for this destination. The URL is not a dialing authority. */
export type AuthorizedFederationRequest = RelayApplicationRequest;
export type FederationResponse = Response;
export interface FederationTransport {
  request(destination: HostRef, request: AuthorizedFederationRequest, signal: AbortSignal): Promise<FederationResponse>;
}
export interface FederationTransportPorts extends HostRef {
  /** Resolve against current membership. Missing hosts have no route. */
  route(hostId: string): 'direct' | 'relay' | undefined;
  local(request: AuthorizedFederationRequest, signal: AbortSignal): Promise<Response>;
  direct(hostId: string, request: AuthorizedFederationRequest, signal: AbortSignal): Promise<Response>;
  relay(hostId: string, request: AuthorizedFederationRequest, signal: AbortSignal): Promise<Response>;
}
export const PO_FEDERATION_TRANSPORT_CONTRACT = defineServiceContract<FederationTransport>()(
  'po/federation-transport',
  {
    scope: 'host',
    description: 'Dispatch signed federation requests within one enrolled network.',
  },
);
