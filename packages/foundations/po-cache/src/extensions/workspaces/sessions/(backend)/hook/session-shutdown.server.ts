import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { CacheServerRuntime, type CacheServerRuntimeId } from '../_lib/serverRuntime';

export default defineHook<'session_shutdown', never, CacheServerRuntimeId>(
  Effect.map(CacheServerRuntime, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'session_shutdown') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'session_shutdown' }
    >),
    name: 'cache-flush-session',
    description: 'Flush cache statistics and release retention settings when the session shuts down.',
  })),
);
