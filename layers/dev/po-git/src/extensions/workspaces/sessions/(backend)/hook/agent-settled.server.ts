import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (session) => ({
    ...session.hooks.settled,
    name: 'git-notify-checkout-when-settled',
    description: 'Notify the session diff channel when the agent settles to refresh checkout changes.',
  })),
);
