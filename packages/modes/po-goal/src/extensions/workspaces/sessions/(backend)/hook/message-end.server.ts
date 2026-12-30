import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'message_end') as Extract<
      (typeof server.hooks)[number],
      { event: 'message_end' }
    >),
    name: 'collect-goal-run-messages',
    description: 'Collect completed messages when present for goal-run failure and progress assessment.',
  })),
);
