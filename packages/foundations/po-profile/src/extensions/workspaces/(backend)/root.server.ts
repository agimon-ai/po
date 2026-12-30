import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import {
  createProfileEnrichmentHookRegistry,
  PROFILE_ENRICHMENT_WORKSPACE_HOOKS_CONTRACT,
} from '../../../services/profileEnrichment';
import { WorkspaceEngine, makeWorkspaceEngine } from '../../../services/workspaceEngine';
export default defineRoot(Effect.void, {
  exclusive: false,
  services: [
    defineService(WorkspaceEngine, makeWorkspaceEngine),
    defineService(PROFILE_ENRICHMENT_WORKSPACE_HOOKS_CONTRACT, Effect.sync(createProfileEnrichmentHookRegistry)),
  ],
});
