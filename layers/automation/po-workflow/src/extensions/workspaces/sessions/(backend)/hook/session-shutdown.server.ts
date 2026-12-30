import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { defineHook, type HookMetadata } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

// Optional: the host drops an undefined build, so a runtime without this hook mounts nothing here.
export default defineHook<'session_shutdown', never, Effect.Services<typeof sessionRoot.tag>>(
  Effect.map(sessionRoot.tag, (root) => {
    const hook = root.hooks?.[1] as PoHeadlessHook<'session_shutdown'> | undefined;
    return hook === undefined
      ? undefined
      : {
          ...hook,
          event: 'session_shutdown' as const,
          name: 'workflow-release-session-control',
          description: 'Release workflow control bindings and per-home controls when the session shuts down.',
        };
  }) as Effect.Effect<
    PoHeadlessHook<'session_shutdown'> & HookMetadata,
    never,
    Effect.Services<typeof sessionRoot.tag>
  >,
);
