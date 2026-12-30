import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';

import { offerEnvironmentHost } from '../../(backend)/_lib/hostOffer';
import { WorkspaceEngine, makeWorkspaceEngine } from '../../../services/workspaceEngine';

export default defineRoot(offerEnvironmentHost, {
  id: '@agimon-ai/po-environment/workspace',
  exclusive: true,
  services: [defineService(WorkspaceEngine, makeWorkspaceEngine)],
});
