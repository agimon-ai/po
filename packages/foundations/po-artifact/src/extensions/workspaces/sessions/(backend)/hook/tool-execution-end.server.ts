import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (runtime) => ({
    ...runtime.toolExecutionEnd,
    name: 'artifact-refresh-after-tool',
    description: 'Refresh the active artifact view after a tool finishes without blocking event draining.',
  })),
);
