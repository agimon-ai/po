import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { ModeServerRuntime, type ModeServerRuntimeId } from '../_lib/serverScope';

export default defineHook<'session_shutdown', never, ModeServerRuntimeId>(
  Effect.map(ModeServerRuntime, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'session_shutdown') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'session_shutdown' }
    >),
    name: 'mode-drain-pending-updates',
    description: 'Stop mode publishing and wait for pending selection updates during shutdown.',
  })),
);
