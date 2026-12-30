import { defineServerCommand } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createProfileServerCommand } from '../_lib/profileServer';
import sessionRoot from '../root.server';

export default defineServerCommand(
  Effect.map(
    Effect.all([sessionRoot.tag, Effect.context<never>()]),
    ([{ agent, state, sources, signal, path, fs, hostHomeDirectory, profileScope, invocation }, logContext]) =>
      createProfileServerCommand(
        agent,
        state,
        sources,
        signal,
        { path, fs, homeDirectory: hostHomeDirectory },
        profileScope,
        invocation,
        logContext,
      ),
  ),
);
