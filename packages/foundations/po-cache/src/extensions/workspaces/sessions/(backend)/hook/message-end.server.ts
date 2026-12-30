import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { CacheServerRuntime, type CacheServerRuntimeId } from '../_lib/serverRuntime';

export default defineHook<'message_end', never, CacheServerRuntimeId>(
  Effect.map(CacheServerRuntime, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'message_end') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'message_end' }
    >),
    name: 'cache-observe-message',
    description: 'Record message usage in cache telemetry and optimizer statistics.',
  })),
);
