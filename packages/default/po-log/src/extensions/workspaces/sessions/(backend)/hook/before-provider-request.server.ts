import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[10]!,
    name: 'trace-provider-request',
    stage: 'finalize',
    description:
      'When active with an object payload, snapshot the provider request and queue shape telemetry without delaying the request.',
  })),
);
