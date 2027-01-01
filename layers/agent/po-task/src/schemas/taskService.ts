import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { TaskService } from '../services/taskService/type';
export const PO_TASK_CONTRACT = defineServiceContract<TaskService>()('po/task', {
  scope: 'session',
  description: 'Inspect session tasks, reconcile protected standing work and verify completion.',
});

export { PO_TASK_OBLIGATION_CONTRACT } from '@agimon-ai/po-core/hubChannel';
