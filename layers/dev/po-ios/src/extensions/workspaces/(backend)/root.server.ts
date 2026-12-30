import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PO_SHELL_CONTRACT } from '@agimon-ai/po-core/serverPlugin';

import { createIosGlobalRoot } from '../../(backend)/_lib/globalRoot';

export default defineRoot(createIosGlobalRoot('workspace'), {
  id: '@agimon-ai/po-ios/workspace',
  exclusive: true,
  inject: [PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT, PO_SHELL_CONTRACT],
});
