import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PO_SHELL_CONTRACT } from '@agimon-ai/po-core/serverPlugin';

import { createIosGlobalRoot } from './_lib/globalRoot';

export default defineRoot(createIosGlobalRoot('host'), {
  id: '@agimon-ai/po-ios/host',
  exclusive: true,
  inject: [PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT, PO_SHELL_CONTRACT],
});
