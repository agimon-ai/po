import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (session) => ({
    ...session.hooks.afterTool,
    name: 'git-notify-checkout-after-tool',
    description: 'Notify the session diff channel after tools that may change the checkout.',
  })),
);
