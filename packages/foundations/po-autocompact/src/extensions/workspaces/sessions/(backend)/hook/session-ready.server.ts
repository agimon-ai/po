import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'session_ready', never, PoRootIdentity<'@agimon-ai/po-autocompact/session'>>(
  Effect.map(root.tag, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'session_ready') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'session_ready' }
    >),
    name: 'restore-autocompact-checkpoint',
    description: 'Restore checkpoint state and resume pending compaction work when the session is ready.',
    stage: 'prepare',
  })),
);
