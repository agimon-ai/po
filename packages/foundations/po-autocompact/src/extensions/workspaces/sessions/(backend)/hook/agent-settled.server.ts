import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'agent_settled', never, PoRootIdentity<'@agimon-ai/po-autocompact/session'>>(
  Effect.map(root.tag, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'agent_settled') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'agent_settled' }
    >),
    name: 'advance-autocompact-settlement',
    description:
      'Queue checkpoint progress after agent settlement; ignore inactive or navigating generations and sessions with pending messages.',
    stage: 'settle',
  })),
);
