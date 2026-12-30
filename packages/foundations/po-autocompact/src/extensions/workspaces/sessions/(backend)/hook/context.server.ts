import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'context', never, PoRootIdentity<'@agimon-ai/po-autocompact/session'>>(
  Effect.map(root.tag, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'context') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'context' }
    >),
    name: 'project-autocompact-context',
    description:
      'While active and not navigating, project checkpoints and bounded historical anchors across native and autocompact boundaries.',
  })),
);
