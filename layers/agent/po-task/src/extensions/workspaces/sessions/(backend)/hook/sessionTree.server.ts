import type { PoHeadlessHookEvent } from '@agimon-ai/po-core/headless';
import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

/** Navigating to another branch may leave behind the earlier task reminder: send it once more if anything is urgent. */
export default defineHook(
  Effect.map(root.tag, (task) => ({
    name: 'task-reset-reminders-after-navigation',
    description: 'Reset reminder delivery and resend urgent tasks after session navigation.',
    event: 'session_tree' as const,
    handle: (event?: Readonly<PoHeadlessHookEvent<'session_tree'>>) => {
      if (event?.status !== 'completed' && event?.status !== undefined) return;
      task.reminder.reset();
      return task.reminder.sync();
    },
  })),
);
