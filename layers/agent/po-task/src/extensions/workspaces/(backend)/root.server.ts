import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { makeTaskRepository, TaskRepository } from '../../../services/taskRepository';
import { makeWorkspaceEngine, WorkspaceEngine } from '../../../services/workspaceEngine';

export default defineRoot(Effect.void, {
  exclusive: false,
  services: [defineService(WorkspaceEngine, makeWorkspaceEngine), defineService(TaskRepository, makeTaskRepository)],
});
