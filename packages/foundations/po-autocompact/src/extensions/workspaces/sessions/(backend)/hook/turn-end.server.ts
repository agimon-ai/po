import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'turn_end', never, PoRootIdentity<'@agimon-ai/po-autocompact/session'>>(
  Effect.map(root.tag, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'turn_end') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'turn_end' }
    >),
    name: 'advance-autocompact-turn',
    description:
      'Queue checkpoint progress after a turn; ignore inactive or navigating generations and sessions with pending messages.',
  })),
);
