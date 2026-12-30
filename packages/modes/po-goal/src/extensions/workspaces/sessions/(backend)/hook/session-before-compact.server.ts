import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'session_before_compact') as Extract<
      (typeof server.hooks)[number],
      { event: 'session_before_compact' }
    >),
    name: 'pause-goal-compaction-checks',
    stage: 'prepare',
    description: 'Invalidate pending goal checks and clear readiness before compaction.',
  })),
);
