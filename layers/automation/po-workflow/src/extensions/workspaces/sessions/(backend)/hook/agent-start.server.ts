import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { defineHook, type HookMetadata } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

// Optional: the host drops an undefined build, so a runtime without this hook mounts nothing here.
export default defineHook<'agent_start', never, Effect.Services<typeof sessionRoot.tag>>(
  Effect.map(sessionRoot.tag, (root) => {
    const hook = root.hooks?.[2] as PoHeadlessHook<'agent_start'> | undefined;
    return hook === undefined
      ? undefined
      : {
          ...hook,
          event: 'agent_start' as const,
          name: 'workflow-mark-agent-started',
          description: 'Notify the workflow lifecycle that the agent has started.',
        };
  }) as Effect.Effect<PoHeadlessHook<'agent_start'> & HookMetadata, never, Effect.Services<typeof sessionRoot.tag>>,
);
