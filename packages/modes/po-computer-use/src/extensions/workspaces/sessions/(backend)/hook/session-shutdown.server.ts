import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { defineHook, defineRoutedContribution, type HookMetadata } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

// Optional: absent without an agent or a Desktop computer-use binding.
export default defineRoutedContribution(
  defineHook(
    Effect.map(root.tag, (server): (PoHeadlessHook<'session_shutdown'> & HookMetadata) | undefined => {
      const hook = server.hooks?.find(
        (entry): entry is PoHeadlessHook<'session_shutdown'> => entry.event === 'session_shutdown',
      );
      if (hook === undefined) return undefined;
      return {
        ...hook,
        name: 'stop-computer-use-session',
        description:
          'In computer-use mode, stop the session activity and stop the desktop client unless it is inactive or failed.',
      };
    }),
  ),
  { cardinality: 'optional' },
);
