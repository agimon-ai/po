import type { SignedFederationEnvelope } from '@agimon-ai/po-web-security';

import type { FederationRoster, FederationEnvelope } from '../schemas/federation';
import type { ConfigurationOperations } from './configuration.js';
import type { Lease, Proposal } from './election.js';

export interface NetworkOperations extends ConfigurationOperations {
  'directory.publish': FederationEnvelope<'po/capabilities/v1'>;
  'directory.read': { networkId: string };
  'roster.read': { networkId: string };
  'roster.apply': SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>;
  'coordinator.vote': Proposal;
  'coordinator.lease': Lease;
  'coordinator.mutate': { lease: Lease; operation: string; input: unknown };
}
export const NETWORK_OPERATIONS = [
  'directory.publish',
  'directory.read',
  'roster.read',
  'roster.apply',
  'coordinator.vote',
  'coordinator.lease',
  'coordinator.mutate',
  'configuration.promise',
  'configuration.accept',
  'configuration.activate',
  'configuration.history',
  'configuration.genesis',
] as const;
export type NetworkOperation = keyof NetworkOperations;
export type NetworkOperationHandlers = {
  [K in NetworkOperation]: {
    validate(input: unknown): input is NetworkOperations[K];
    authorize(input: NetworkOperations[K]): Promise<boolean>;
    handle(input: NetworkOperations[K]): Promise<unknown>;
  };
};

/** An allowlist is not authority. Each handler must verify caller scope and proofs.
 * The nested mutation operation must itself be allowlisted by its destination.
 */
export function createNetworkRouter(handlers: NetworkOperationHandlers) {
  return async (operation: string, input: unknown): Promise<unknown> => {
    if (!(NETWORK_OPERATIONS as readonly string[]).includes(operation)) throw new Error('Unknown network operation');
    const handler = handlers[operation as NetworkOperation] as {
      validate(input: unknown): boolean;
      authorize(input: unknown): Promise<boolean>;
      handle(input: unknown): Promise<unknown>;
    };
    if (!handler.validate(input) || !(await handler.authorize(input))) throw new Error('Denied network operation');
    return handler.handle(input);
  };
}
