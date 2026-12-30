import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'agent_settled', never, PoRootIdentity<'@agimon-ai/po-autostop/session'>>(
  Effect.map(root.tag, (watch) => ({
    ...(watch.hooks.find((hook) => hook.event === 'agent_settled') as Extract<
      (typeof watch.hooks)[number],
      { event: 'agent_settled' }
    >),
    name: 'autostop-schedule-idle-check',
    stage: 'finalize',
    description: 'Check session activity and schedule an idle shutdown recheck after a run settles.',
  })),
);
