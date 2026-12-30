import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createWorkflowChannel } from '../../../services/workflowChannel';

export default defineChannel(Effect.sync(createWorkflowChannel));
