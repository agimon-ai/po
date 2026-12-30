import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineServerTool(
  Effect.map(root.tag, (value) => {
    const tool = value.tools.find((candidate) => candidate.name === 'complete_plan');
    if (!tool) throw new Error('Plan tool is missing: complete_plan');
    return tool;
  }),
);
