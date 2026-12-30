import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { defineHook, type HookMetadata } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

// Optional: the host drops an undefined build, so a runtime without this hook mounts nothing here.
export default defineHook<'agent_settled', never, Effect.Services<typeof sessionRoot.tag>>(
  Effect.map(sessionRoot.tag, (root) => {
    const hook = root.hooks?.[3] as PoHeadlessHook<'agent_settled'> | undefined;
    return hook === undefined
      ? undefined
      : {
          ...hook,
          event: 'agent_settled' as const,
          name: 'workflow-delegate-optional-settle',
          description: 'Delegate agent settling to the workflow runtime when it provides a settle handler.',
        };
  }) as Effect.Effect<PoHeadlessHook<'agent_settled'> & HookMetadata, never, Effect.Services<typeof sessionRoot.tag>>,
);
