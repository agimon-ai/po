import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'session_before_compact', never, PoRootIdentity<'@agimon-ai/po-autocompact/session'>>(
  Effect.map(root.tag, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'session_before_compact') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'session_before_compact' }
    >),
    name: 'coordinate-autocompact-request',
    description:
      'While active and not navigating, handle manual compaction and cancel threshold compaction when an enabled checkpoint is pending or ready.',
  })),
);
