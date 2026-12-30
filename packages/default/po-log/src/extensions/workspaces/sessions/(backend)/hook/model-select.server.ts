import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[8]!,
    name: 'trace-model-selection',
    description: 'While telemetry is active, record the selected provider and model in a queued trace span.',
  })),
);
