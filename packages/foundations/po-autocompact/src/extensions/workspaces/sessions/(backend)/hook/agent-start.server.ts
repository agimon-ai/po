import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'agent_start', never, PoRootIdentity<'@agimon-ai/po-autocompact/session'>>(
  Effect.map(root.tag, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'agent_start') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'agent_start' }
    >),
    name: 'cancel-idle-autocompact',
    description: 'Cancel assistant idle compaction when an agent run begins.',
    stage: 'prepare',
  })),
);
