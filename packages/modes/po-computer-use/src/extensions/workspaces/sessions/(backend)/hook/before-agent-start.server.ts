import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { defineHook, defineRoutedContribution, type HookMetadata } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

// Optional: absent without an agent or a Desktop computer-use binding.
export default defineRoutedContribution(
  defineHook(
    Effect.map(root.tag, (server): (PoHeadlessHook<'before_agent_start'> & HookMetadata) | undefined => {
      const hook = server.hooks?.find(
        (entry): entry is PoHeadlessHook<'before_agent_start'> => entry.event === 'before_agent_start',
      );
      if (hook === undefined) return undefined;
      return {
        ...hook,
        name: 'inject-computer-use-guidance',
        description:
          'In computer-use mode with an available enabled desktop and approval capability, append active-control or narrow-grant request guidance.',
      };
    }),
  ),
  { cardinality: 'optional' },
);
