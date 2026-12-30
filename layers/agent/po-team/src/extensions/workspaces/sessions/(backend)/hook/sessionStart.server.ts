import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import teamRoot from '../root.server';

export default defineHook(
  Effect.map(teamRoot.tag, (root) => ({
    name: 'team-restore-subagent-runs',
    description: 'Restore stored subagent runs and their intercom bindings after parent tool admission.',
    event: 'session_ready' as const,
    handle: () => root.restoreRuns(),
  })),
);
