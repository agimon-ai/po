import type { ModelGatewayHostRuntime } from '@agimon-ai/po-core/modelGateway';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

/** Bound to the same owner and org as the activation's home and host transport. */
export interface GatewayAuthority {
  readonly runtime: ModelGatewayHostRuntime;
  authorizeOwner(request: Request): Promise<boolean>;
  allowsPeer(hostId: string, operation: 'lend' | 'borrow'): boolean;
}

export const PO_GATEWAY_AUTHORITY_CONTRACT = defineServiceContract<GatewayAuthority>()('po/gateway-authority', {
  scope: 'host',
  description: 'Use the admitted provider runtime and current owner and peer permissions for model sharing.',
});
