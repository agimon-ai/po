import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'before_agent_start', never, typeof root.tag.Identifier>(
  Effect.map(root.tag, (value) => ({
    ...value.hooks[0],
    name: 'inject-plan-mode-guidance',
    description:
      'In Plan mode, refresh planning flavors and append planning guidance plus the current plan, preferring disk content with saved-content fallback.',
  })),
);
