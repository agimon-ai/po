import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks.find((hook) => hook.event === 'provider_request_observed')!,
    name: 'compare-provider-prefix',
    description: 'Compare final provider request prefixes within a conversation without recording their contents.',
  })),
);
