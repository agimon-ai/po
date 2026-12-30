import { PO_FEDERATION_CLIENT_SERVICE, type PoFederationClient } from '@agimon-ai/po-core';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export const FEDERATION_CLIENT = defineServiceContract<PoFederationClient>()(PO_FEDERATION_CLIENT_SERVICE, {
  scope: 'host',
  description: 'The networked host client for central Calendar calls, grants and cross-host fires.',
});
