import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { CacheServerRuntime, type CacheServerRuntimeId } from '../_lib/serverRuntime';

export default defineHook<'session_start', never, CacheServerRuntimeId>(
  Effect.map(CacheServerRuntime, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'session_start') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'session_start' }
    >),
    name: 'cache-initialize-session',
    description: 'Initialize cache telemetry, retention, and persisted statistics for the session.',
    stage: 'settle',
  })),
);
