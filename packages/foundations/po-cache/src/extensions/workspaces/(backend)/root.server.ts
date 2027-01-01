import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { createOptimizerSupport } from '../../../services/optimizerSupport';

/** The workspace owns the reader and its filesystem. Never borrow the first session's grants. */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const fs = yield* PO_FS_CONTRACT;
    const path = yield* Path.Path;
    const context = host.scope === 'workspace' ? host.context : undefined;
    const environment = context?.environment ?? {};
    const home = context?.homeDirectory ?? environment.HOME ?? environment.USERPROFILE;
    if (!home || !context?.workspaceRoot) return {};
    const directory = environment.PI_CODING_AGENT_DIR?.trim()
      ? piAgentDirectory(environment, home, path)
      : path.join(home, '.pi', 'agent');
    const support = createOptimizerSupport(directory, environment, fs, path, home, context.workspaceRoot);
    return { reader: support.footerReader };
  }),
  {
    id: '@agimon-ai/po-cache/workspace',
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PO_FS_CONTRACT],
  },
);
