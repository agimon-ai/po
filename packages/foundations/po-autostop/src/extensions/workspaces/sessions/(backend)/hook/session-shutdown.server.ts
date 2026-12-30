import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'session_shutdown', never, PoRootIdentity<'@agimon-ai/po-autostop/session'>>(
  Effect.map(root.tag, (watch) => ({
    ...(watch.hooks.find((hook) => hook.event === 'session_shutdown') as Extract<
      (typeof watch.hooks)[number],
      { event: 'session_shutdown' }
    >),
    name: 'autostop-stop-idle-watch',
    stage: 'prepare',
    description: 'Cancel the idle shutdown watch when the session shuts down.',
  })),
);
