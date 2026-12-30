import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createWorkflowApi } from '../../../../services/workflowHubApi';
import hostRoot from '../../root.server';

export default defineRoute(
  Effect.map(hostRoot.tag, (root) => createWorkflowApi(root.runtime, undefined, undefined, () => root.approvals())),
);
