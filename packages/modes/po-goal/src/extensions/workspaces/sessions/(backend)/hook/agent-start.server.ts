import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'agent_start') as Extract<
      (typeof server.hooks)[number],
      { event: 'agent_start' }
    >),
    name: 'initialize-goal-run',
    description:
      'Invalidate pending checks, advance the run epoch, and reset message and tool-attempt tracking for the current goal run.',
  })),
);
