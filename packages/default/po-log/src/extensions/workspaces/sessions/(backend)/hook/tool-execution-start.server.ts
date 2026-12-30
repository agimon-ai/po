import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[5]!,
    name: 'trace-tool-start',
    description:
      'While telemetry is active, capture tool timing and record tool-call debug telemetry in a queued trace span.',
  })),
);
