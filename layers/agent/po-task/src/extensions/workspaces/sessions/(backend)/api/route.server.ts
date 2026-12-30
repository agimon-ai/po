import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createTaskApi } from '../../../../../services/taskReadApi';
import root from '../root.server';

export default defineRoute(Effect.map(root.tag, (task) => createTaskApi(task.readGraph)));
