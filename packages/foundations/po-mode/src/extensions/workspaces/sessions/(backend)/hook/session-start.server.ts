import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { ModeServerRuntime, type ModeServerRuntimeId } from '../_lib/serverScope';

export default defineHook<'session_start', never, ModeServerRuntimeId>(
  Effect.map(ModeServerRuntime, (runtime) => ({
    ...(runtime.hooks.find((hook) => hook.event === 'session_start') as Extract<
      (typeof runtime.hooks)[number],
      { event: 'session_start' }
    >),
    name: 'mode-restore-session-selection',
    description: 'Restore the persisted mode selection and publish the session mode catalog.',
    stage: 'prepare',
  })),
);
