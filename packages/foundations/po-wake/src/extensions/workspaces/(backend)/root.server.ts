import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';

import { createWakeRoot } from '../../../services/wakeRoot';

// Offer from the workspace even when it reuses the same build's host root.
export default defineRoot(createWakeRoot('workspace'), {
  id: '@agimon-ai/po-wake/workspace',
  exclusive: true,
  inject: [PO_SERVER_SCOPE_CONTRACT],
});
