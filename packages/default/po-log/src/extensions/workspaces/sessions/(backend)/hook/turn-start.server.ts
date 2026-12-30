import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[3]!,
    name: 'trace-turn-start',
    description:
      'While telemetry is active, capture turn timing and record turn-start debug telemetry in a queued trace span.',
  })),
);
