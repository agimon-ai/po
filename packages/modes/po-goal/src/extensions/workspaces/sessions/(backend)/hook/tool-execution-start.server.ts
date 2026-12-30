import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'tool_execution_start') as Extract<
      (typeof server.hooks)[number],
      { event: 'tool_execution_start' }
    >),
    name: 'mark-goal-tool-attempt',
    description: 'Mark that the current goal run attempted a tool for tool-free repeat detection.',
  })),
);
