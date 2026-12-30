import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find(
      (hook) => hook.event === 'session_tree' && hook.name === 'fence-goal-navigation-start',
    ) as Extract<(typeof server.hooks)[number], { event: 'session_tree' }>),
    name: 'fence-goal-navigation-start',
    stage: 'guard',
    description: 'Synchronously fence pending goal work when session tree navigation starts.',
  })),
);
