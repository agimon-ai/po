import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import notificationRoot from '../root.server';

/** A host without a home directory runs no idle check, so the hook does nothing there. */
export default defineHook(
  Effect.map(notificationRoot.tag, (root) => ({
    ...(root.hooks.find((hook) => hook.event === 'agent_start') ?? { event: 'agent_start', handle: () => undefined }),
    event: 'agent_start',
    name: 'notification-reset-idle-check',
    description: 'Reset the idle input check and cancel any pending check when an agent run starts.',
  })),
);
