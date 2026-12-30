import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { defineHook, type HookMetadata } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

// Optional: the host drops an undefined build, so a runtime without this hook mounts nothing here.
export default defineHook<'tool_execution_end', never, Effect.Services<typeof sessionRoot.tag>>(
  Effect.map(sessionRoot.tag, (root) => {
    const hook = root.hooks?.[0] as PoHeadlessHook<'tool_execution_end'> | undefined;
    return hook === undefined
      ? undefined
      : {
          ...hook,
          event: 'tool_execution_end' as const,
          name: 'workflow-publish-lifecycle-after-tool',
          description: 'Publish workflow runs and catalog updates and deliver completions after tool execution.',
        };
  }) as Effect.Effect<
    PoHeadlessHook<'tool_execution_end'> & HookMetadata,
    never,
    Effect.Services<typeof sessionRoot.tag>
  >,
);
