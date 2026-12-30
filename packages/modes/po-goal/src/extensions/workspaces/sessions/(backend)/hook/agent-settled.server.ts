import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'agent_settled') as Extract<
      (typeof server.hooks)[number],
      { event: 'agent_settled' }
    >),
    name: 'assess-goal-run',
    stage: 'settle',
    description:
      'For a current unsettled goal run, update usage, retain failures or budget limits, persist progress, and schedule a completion check.',
  })),
);
