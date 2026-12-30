import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { WorkspaceEngine } from '../../../../services/workspaceEngine';
import { services } from './_lib/intelligenceRuntime';

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-intelligence/session',
  exclusive: false,
  inject: [PO_SERVER_SCOPE_CONTRACT, WorkspaceEngine],
  services,
});
