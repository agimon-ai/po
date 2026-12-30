import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_CRYPTO_CONTRACT,
  PO_VAULT_KEY_FILES_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';

import { PO_PLUGIN_VAULT_CONTRACT, PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT } from '../../schemas/contracts';
import { createPoVaultGlobalRoot } from './_lib/vaultRoot';

export default defineRoot(createPoVaultGlobalRoot, {
  id: '@agimon-ai/po-vault/host',
  // One live generation only: a reload stops the old one first instead of running two side by side.
  exclusive: true,
  publishes: [PO_PLUGIN_VAULT_CONTRACT, PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT],
  inject: [PO_SERVER_SCOPE_CONTRACT, PO_HOST_CRYPTO_CONTRACT],
  optionalHostCapabilities: [PO_VAULT_KEY_FILES_CONTRACT],
});
