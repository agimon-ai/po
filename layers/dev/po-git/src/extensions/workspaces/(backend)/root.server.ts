import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { GIT_ENGINE_CONTRACT } from '../../../schemas/gitEngine';
import { workspaceGitEngine } from '../../../services/workspaceGitEngine';

/** The workspace's checkout engine, shared by every session beneath it. */
export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-git/workspace',
  exclusive: false,
  inject: [PO_FS_CONTRACT],
  services: [defineService(GIT_ENGINE_CONTRACT, workspaceGitEngine)],
});
