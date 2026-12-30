import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineHook(
  Effect.map(logRoot.tag, (root) => ({
    ...root.hooks[0]!,
    name: 'trace-session-start',
    description:
      'While telemetry is active, refresh thinking settings and record session startup in a queued trace span.',
  })),
);
