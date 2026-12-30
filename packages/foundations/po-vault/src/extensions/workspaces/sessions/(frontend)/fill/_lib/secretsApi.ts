import { browserTransport } from '@agimon-ai/po-web-security/browser';

import type { SecretRequest } from '../../../../../../types/vaultSecrets';

/** The cockpit's authenticated fetch, so a remote browser reaches the hub's Vault routes as the page does. */
export const secretRequest: SecretRequest = (input, init) => browserTransport.fetch(input, init);
