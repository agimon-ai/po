import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

import { TaskRepository } from '../../../../services/taskRepository';

export default defineServiceContract(TaskRepository);
