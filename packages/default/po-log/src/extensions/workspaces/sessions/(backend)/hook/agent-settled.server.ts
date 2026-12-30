import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[1]!,
    name: 'trace-agent-settlement',
    description: 'While telemetry is active, record agent settlement debug telemetry in a queued trace span.',
  })),
);
