import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';

import { createSandboxProvidersRoot } from './_lib/sandboxProviders';

/** The host's workspace sandbox providers (`system`, `unkernel`, `container`) and their lifecycles. */
export default defineRoot(createSandboxProvidersRoot, {
  exclusive: true,
  id: '@agimon-ai/po-sandbox/host',
  optionalHostCapabilities: [
    PO_HOST_RUNTIME_CONTRACT,
    PO_HOST_PROCESS_CONTRACT,
    PO_HOST_CRYPTO_CONTRACT,
    PO_HOST_NETWORK_CONTRACT,
    PO_MODULE_LOADER_CONTRACT,
  ],
});
