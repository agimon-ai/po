import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { PoWorkspaceSandboxProvider } from '@agimon-ai/po-core/workspaceSandboxes';

/** Only a host with disposable project execution may bind this optional provider. */
export const PO_CLOUD_SANDBOX_CONTRACT = defineServiceContract<PoWorkspaceSandboxProvider>()('po/cloud-sandbox', {
  scope: 'host',
  description: 'Run approved disposable workspace checks without a session shell.',
});
