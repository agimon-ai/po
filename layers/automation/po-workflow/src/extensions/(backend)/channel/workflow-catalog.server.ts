import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createWorkflowCatalogChannel } from '../../../services/workflowCatalogChannel';
import hostRoot from '../root.server';

export default defineChannel(
  Effect.map(hostRoot.tag, (root) => createWorkflowCatalogChannel({ runtime: root.runtime })),
);
