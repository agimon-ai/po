import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_HOST_NETWORK_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { WorkspaceEngine } from '../../../../services/workspaceEngine';
import { services } from './_lib/reviewRuntime';

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-review/session',
  exclusive: false,
  inject: [PoHeadlessHost, PO_FS_CONTRACT, WorkspaceEngine],
  optionalHostCapabilities: [PO_HOST_NETWORK_CONTRACT],
  services,
});
