import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[4]!,
    name: 'trace-turn-results',
    description:
      'While telemetry is active, record turn duration, usage, failures, and tool token samples in a queued trace span.',
  })),
);
