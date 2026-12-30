import type { PoHeadlessHookEvent } from '@agimon-ai/po-core/headless';
import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

/** Compaction dropped the earlier task reminder: send it once more if anything is urgent. */
export default defineHook(
  Effect.map(root.tag, (task) => ({
    name: 'task-reset-reminders-after-compaction',
    description: 'Reset reminder delivery and resend urgent tasks after session compaction.',
    event: 'session_compact' as const,
    after: ['restore-runner-compaction-context'],
    handle: (event: Readonly<PoHeadlessHookEvent<'session_compact'>>) => {
      if (event.status !== 'completed') return;
      task.reminder.reset();
      return task.reminder.sync();
    },
  })),
);
