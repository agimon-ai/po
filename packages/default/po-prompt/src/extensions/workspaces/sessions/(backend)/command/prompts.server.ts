import { defineServerCommand } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { scopedPromptStore } from '../../../../../services/fileSystemPromptStore';
import { createServerPromptCommand } from '../../../../../services/serverPrompts';

export default defineServerCommand(
  Effect.gen(function* () {
    const store = yield* scopedPromptStore;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return createServerPromptCommand(store, scope);
  }),
);
