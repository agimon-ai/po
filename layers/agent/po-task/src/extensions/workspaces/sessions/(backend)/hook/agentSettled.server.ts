import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

/** An idle session takes a due reminder now, so the next prompt already sees it. */
export default defineHook(
  Effect.map(root.tag, (task) => ({
    name: 'task-sync-due-reminders',
    description: 'Deliver due task reminders while the agent is idle.',
    event: 'agent_settled' as const,
    handle: () => task.reminder.sync(),
  })),
);
