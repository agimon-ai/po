import type { PoLeaderBinding } from '../../src/exports/leader';
import { PoLeaderRegistry } from '../../src/exports/leaderRegistry';

export const TASK_LEADER_SOURCE = '@agimon-ai/po-task';

/**
 * The po-task root binding under test.
 *
 * `order` sits between po-plan's 60 and the core help group's 70, so the
 * assertions can pin the position rather than the literal number.
 */
export const TASK_LEADER_BINDING: PoLeaderBinding = {
  id: 'tasks.open',
  path: [{ key: 't', label: 'tasks', order: 65 }],
  command: { name: 'tasks' },
};

export function createPlanLeaderRegistry(): PoLeaderRegistry {
  const registry = new PoLeaderRegistry();
  registry.register({
    source: '@agimon-ai/po-plan',
    bindings: [
      {
        id: 'plan.toggle',
        path: [
          { key: 'p', label: 'plan', order: 60 },
          { key: 'p', label: 'toggle' },
        ],
        command: { name: 'plan' },
      },
    ],
  });
  return registry;
}

/** Plan plus po-task, the shape the editor sees once DXX-2 lands. */
export function createPoLeaderRegistry(): PoLeaderRegistry {
  const registry = createPlanLeaderRegistry();
  registry.register({
    source: TASK_LEADER_SOURCE,
    bindings: [TASK_LEADER_BINDING],
  });
  return registry;
}
