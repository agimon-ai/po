import type { PoHeadlessHookEvent } from '@agimon-ai/po-core/headless';
import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import teamRoot from '../root.server';

/** Navigating to another branch may leave the roster note behind: send the roster again. */
export default defineHook(
  Effect.map(teamRoot.tag, (root) => ({
    name: 'team-reset-roster-after-navigation',
    description: 'Reset and redeliver the team roster after session navigation.',
    event: 'session_tree' as const,
    after: ['task-reset-reminders-after-navigation'],
    handle: (event?: Readonly<PoHeadlessHookEvent<'session_tree'>>) => {
      if (event?.status !== 'completed' && event?.status !== undefined) return;
      root.roster.reset();
      return root.roster.sync();
    },
  })),
);
