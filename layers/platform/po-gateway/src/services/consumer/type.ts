import type { HostRequests, SharedModelProvider } from '@agimon-ai/po-core/modelGateway';

import type { GatewaySettings } from '../../schemas/gateway';
import type { Invocation } from '../gatewayIO';

export interface GatewayConsumerOptions {
  invocation: Invocation;
  hostRequests: HostRequests;
  signal: AbortSignal;
  onNotice: (message: string) => void;
}
export interface GatewayConsumer {
  register(this: void): Promise<SharedModelProvider[]>;
  peers(this: void): Promise<GatewaySettings['peers']>;
  close(this: void): void;
}
