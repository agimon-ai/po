import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { CacheServerRuntime, type CacheServerRuntimeId } from '../_lib/serverRuntime';

export default defineHook<'tool_execution_end', never, CacheServerRuntimeId>(
  Effect.map(CacheServerRuntime, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'tool_execution_end') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'tool_execution_end' }
    >),
    name: 'cache-refresh-after-tool',
    description: 'Refresh cache configuration and statistics after a top-level tool finishes.',
  })),
);
