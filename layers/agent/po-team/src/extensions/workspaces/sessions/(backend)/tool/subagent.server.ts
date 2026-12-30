import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createHeadlessSubagentTool } from '../../../../../services/headlessSubagentTool';
import root from '../root.server';

export default defineServerTool(
  Effect.map(root.tag, (team) =>
    createHeadlessSubagentTool(team.runtime, team.execution, team.sessionConfig, team.modelTiers),
  ),
);
