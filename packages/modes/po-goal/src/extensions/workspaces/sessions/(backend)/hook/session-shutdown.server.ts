import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'session_shutdown') as Extract<
      (typeof server.hooks)[number],
      { event: 'session_shutdown' }
    >),
    name: 'persist-goal-shutdown',
    description: 'Fence pending goal work and queue persistence of goal state on session shutdown.',
  })),
);
