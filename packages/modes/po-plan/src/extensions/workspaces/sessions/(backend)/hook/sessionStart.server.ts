import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'session_start', never, typeof root.tag.Identifier>(
  Effect.map(root.tag, (value) => ({
    ...value.hooks[1],
    name: 'restore-plan-session',
    description:
      'Restore plan state and publish its mode and saved-plan status; restore the saved model override when Plan is not selected.',
  })),
);
