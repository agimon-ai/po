import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_PACKAGE_RESOURCE_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { profileMemoryEnabled } from '../../../../../services/profileMemoryStore';

export default defineContribution(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    if (!profileMemoryEnabled(scope)) return undefined;
    const resources = yield* PO_PACKAGE_RESOURCE_CONTRACT;
    return {
      name: 'codemode-how-to-memory',
      description:
        'Recall prior decisions before asking again: search and read memory for the selected persona or an explicit trusted participant. Keep clearly stated durable preferences, not secrets, task progress or repository facts.',
      kind: 'skill' as const,
      pinned: true,
      path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-memory/SKILL.md'),
      read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-memory/SKILL.md'),
    };
  }),
);
