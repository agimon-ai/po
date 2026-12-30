import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'session_compact', never, PoRootIdentity<'@agimon-ai/po-autocompact/session'>>(
  Effect.map(root.tag, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'session_compact') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'session_compact' }
    >),
    name: 'reconcile-native-compaction',
    description:
      'For a new completed native compaction while active, cancel superseded checkpoint work, merge file state, reset the cycle, and persist telemetry.',
    stage: 'prepare',
  })),
);
