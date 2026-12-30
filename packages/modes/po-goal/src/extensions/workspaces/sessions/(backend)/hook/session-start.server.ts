import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook(
  Effect.map(root.tag, (server) => ({
    ...(server.hooks.find((hook) => hook.event === 'session_start') as Extract<
      (typeof server.hooks)[number],
      { event: 'session_start' }
    >),
    name: 'restore-session-goal',
    description:
      'Queue saved-goal choices loading and session goal restoration, warning if saved choices cannot be loaded.',
  })),
);
