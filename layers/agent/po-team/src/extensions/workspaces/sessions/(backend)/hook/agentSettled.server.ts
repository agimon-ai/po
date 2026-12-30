import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import teamRoot from '../root.server';

/** A settled, idle session publishes its summary and takes a changed roster now, so the next prompt already sees it. */
export default defineHook(
  Effect.map(teamRoot.tag, (root) => ({
    name: 'team-publish-summary-and-sync-roster',
    description: 'Publish the latest user-request summary and deliver a changed team roster while idle.',
    event: 'agent_settled' as const,
    after: ['task-sync-due-reminders'],
    handle: async () => {
      // A summary is a hint for peers: a failed history read never fails the settle.
      await root.publishSummary().catch(() => undefined);
      await root.roster.sync();
    },
  })),
);
