import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'agent_start', never, PoRootIdentity<'@agimon-ai/po-autostop/session'>>(
  Effect.map(root.tag, (watch) => ({
    ...(watch.hooks.find((hook) => hook.event === 'agent_start') as Extract<
      (typeof watch.hooks)[number],
      { event: 'agent_start' }
    >),
    name: 'autostop-cancel-idle-watch',
    description: 'Cancel the idle shutdown watch when an agent run starts.',
  })),
);
