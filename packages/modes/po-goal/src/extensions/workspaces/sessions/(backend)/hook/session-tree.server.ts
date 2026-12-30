import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find(
      (hook) => hook.event === 'session_tree' && hook.name === 'restore-goal-navigation',
    ) as Extract<(typeof server.hooks)[number], { event: 'session_tree' }>),
    name: 'restore-goal-navigation',
    stage: 'settle',
    description: 'Restore authoritative goal state after session tree navigation settles.',
  })),
);
