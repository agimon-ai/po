import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (runtime) => ({
    ...runtime.beforeAgentStart,
    name: 'artifact-declare-storage-folders',
    description: 'Prepare artifact and space folders and add their locations and usage rules to the system prompt.',
  })),
);
