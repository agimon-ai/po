import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';

import { provideBrainSimulation } from '../../../services/brainSimulation';
import { WorkspaceEngine, makeWorkspaceEngine } from '../../../services/workspaceEngine';

export default defineRoot(provideBrainSimulation('workspace'), {
  id: '@agimon-ai/po-help/workspace',
  services: [defineService(WorkspaceEngine, makeWorkspaceEngine)],
  exclusive: true,
  inject: [PO_SERVER_SCOPE_CONTRACT],
});
