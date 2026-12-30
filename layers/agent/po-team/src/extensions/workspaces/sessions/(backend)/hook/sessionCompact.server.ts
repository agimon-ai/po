import type { PoHeadlessHookEvent } from '@agimon-ai/po-core/headless';
import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import teamRoot from '../root.server';

/** Compaction summarised the earlier roster note away: send the roster again. */
export default defineHook(
  Effect.map(teamRoot.tag, (root) => ({
    name: 'team-reset-roster-after-compaction',
    description: 'Reset and redeliver the team roster after compaction completes.',
    event: 'session_compact' as const,
    after: ['restore-runner-compaction-context', 'task-reset-reminders-after-compaction'],
    handle: (event: Readonly<PoHeadlessHookEvent<'session_compact'>>) => {
      if (event.status !== 'completed') return;
      root.roster.reset();
      return root.roster.sync();
    },
  })),
);
