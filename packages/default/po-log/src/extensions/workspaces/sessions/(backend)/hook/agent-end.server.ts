import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[9]!,
    name: 'trace-agent-completion',
    description:
      'While telemetry is active, record agent duration and message count in a queued trace span, then flush telemetry.',
  })),
);
