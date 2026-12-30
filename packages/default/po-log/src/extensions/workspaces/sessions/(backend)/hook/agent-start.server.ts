import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[7]!,
    name: 'trace-agent-start',
    description: 'While telemetry is active, reset turn timing and record agent startup in a queued trace span.',
  })),
);
