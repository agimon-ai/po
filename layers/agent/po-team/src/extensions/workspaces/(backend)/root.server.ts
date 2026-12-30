import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { TeamCatalog, makeTeamCatalog } from '../../../services/workspaceEngine';

export default defineRoot(Effect.void, { exclusive: false, services: [defineService(TeamCatalog, makeTeamCatalog)] });
