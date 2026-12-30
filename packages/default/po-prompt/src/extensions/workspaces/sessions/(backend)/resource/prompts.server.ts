import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { scopedPromptStore } from '../../../../../services/fileSystemPromptStore';

export default defineContribution(
  Effect.map(scopedPromptStore, (store) => ({
    name: 'po/prompts',
    kind: 'prompt' as const,
    read: async () => JSON.stringify(await store.list(), null, 2),
  })),
);
