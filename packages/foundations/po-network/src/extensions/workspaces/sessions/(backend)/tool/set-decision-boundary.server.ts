import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createSetDecisionBoundaryTool } from '../../../../../services/coordinatorSessions';

// Hosts with code mode use `sessions.setDecisionBoundary` instead; root.server.ts withdraws this tool while code mode
// is bound or when the session is not a coordinator.
export default defineServerTool(
  Effect.map(PO_SERVER_HOST_CONTRACT, (host) =>
    createSetDecisionBoundaryTool({
      provenance: () => host.context.sessionContext?.provenance,
      coordination: () => host.context.coordination,
    }),
  ),
);
