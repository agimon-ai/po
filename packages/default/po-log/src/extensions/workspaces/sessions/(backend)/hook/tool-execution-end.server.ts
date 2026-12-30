import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[6]!,
    name: 'trace-tool-result',
    description:
      'While telemetry is active, record tool outcome and duration in a queued trace span and flush external tool results.',
  })),
);
