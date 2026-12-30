import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[2]!,
    name: 'trace-session-shutdown',
    description: 'While telemetry is active, record session completion once and clear the telemetry status.',
    stage: 'finalize',
  })),
);
