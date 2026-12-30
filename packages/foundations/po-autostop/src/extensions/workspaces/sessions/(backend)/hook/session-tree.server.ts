import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'session_tree', never, PoRootIdentity<'@agimon-ai/po-autostop/session'>>(
  Effect.map(root.tag, (watch) => ({
    ...(watch.hooks.find((hook) => hook.event === 'session_tree') as Extract<
      (typeof watch.hooks)[number],
      { event: 'session_tree' }
    >),
    name: 'autostop-recheck-session-tree',
    stage: 'finalize',
    description: 'Recheck idle shutdown eligibility when the session tree changes.',
  })),
);
