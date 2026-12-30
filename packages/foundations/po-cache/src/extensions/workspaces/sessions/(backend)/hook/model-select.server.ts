import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { CacheServerRuntime, type CacheServerRuntimeId } from '../_lib/serverRuntime';

export default defineHook<'model_select', never, CacheServerRuntimeId>(
  Effect.map(CacheServerRuntime, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'model_select') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'model_select' }
    >),
    name: 'cache-check-model-compatibility',
    description: 'Check cache compatibility for the selected model and publish refreshed statistics.',
  })),
);
