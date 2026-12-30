import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'session_tree', never, PoRootIdentity<'@agimon-ai/po-autocompact/session'>>(
  Effect.map(root.tag, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'session_tree') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'session_tree' }
    >),
    name: 'restore-autocompact-navigation',
    description:
      'While active, abort checkpoint work when navigation starts and restore state when navigation finishes.',
    stage: 'prepare',
  })),
);
