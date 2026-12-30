import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (runtime) => ({
    ...runtime.agentSettled,
    name: 'artifact-trim-temporary-files',
    description:
      'When the agent settles, at most every 10 minutes, keep the session temp folder to its 50 most recently modified files, dropping files 21 to 50 once idle 24 hours.',
  })),
);
