import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'context', never, typeof root.tag.Identifier>(
  Effect.map(root.tag, (value) => ({
    ...value.hooks[2],
    name: 'project-plan-state-context',
    after: ['project-autocompact-context'],
    description:
      'For array context, remove legacy Plan notes and retain or inject the latest notice matching the current Plan selection.',
  })),
);
