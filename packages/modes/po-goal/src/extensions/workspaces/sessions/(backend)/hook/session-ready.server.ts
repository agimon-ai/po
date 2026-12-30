import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'session_ready') as Extract<
      (typeof server.hooks)[number],
      { event: 'session_ready' }
    >),
    name: 'check-restored-goal',
    stage: 'settle',
    description: 'Check a restored active goal only after session recovery.',
  })),
);
