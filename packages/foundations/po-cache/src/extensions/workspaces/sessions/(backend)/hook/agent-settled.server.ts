import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { CacheServerRuntime, type CacheServerRuntimeId } from '../_lib/serverRuntime';

export default defineHook<'agent_settled', never, CacheServerRuntimeId>(
  Effect.map(CacheServerRuntime, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'agent_settled') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'agent_settled' }
    >),
    name: 'cache-publish-settled-statistics',
    description: 'Refresh cache configuration and publish statistics after an agent run settles.',
  })),
);
