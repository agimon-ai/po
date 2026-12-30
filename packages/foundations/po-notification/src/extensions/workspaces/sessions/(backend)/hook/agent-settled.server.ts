import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import notificationRoot from '../root.server';

/** A host without a home directory runs no idle check, so the hook does nothing there. */
export default defineHook(
  Effect.map(notificationRoot.tag, (root) => ({
    ...(root.hooks.find((hook) => hook.event === 'agent_settled') ?? {
      event: 'agent_settled',
      handle: () => undefined,
    }),
    event: 'agent_settled',
    name: 'notification-arm-idle-check',
    description: 'Arm one input-needed check for an eligible settled run, waiting for idle attention before execution.',
    stage: 'settle',
  })),
);
