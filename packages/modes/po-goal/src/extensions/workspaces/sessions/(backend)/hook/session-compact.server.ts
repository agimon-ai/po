import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'session_compact') as Extract<
      (typeof server.hooks)[number],
      { event: 'session_compact' }
    >),
    name: 'resume-goal-compaction-checks',
    stage: 'settle',
    description:
      'Invalidate pending checks, restore readiness for an active goal, and schedule a check after compaction.',
  })),
);
