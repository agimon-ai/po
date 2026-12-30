import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'model_select') as Extract<
      (typeof server.hooks)[number],
      { event: 'model_select' }
    >),
    name: 'reschedule-goal-model-check',
    description: 'Invalidate the pending goal check and schedule a new check after model selection.',
  })),
);
