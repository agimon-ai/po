import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';

import { createWakeRoot } from '../../services/wakeRoot';

export default defineRoot(createWakeRoot('host'), {
  id: '@agimon-ai/po-wake/host',
  exclusive: true,
  inject: [PO_SERVER_SCOPE_CONTRACT],
});
