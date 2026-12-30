import type { PoHeadlessActivity } from '@agimon-ai/po-core/headless';
import { defineActivity, defineRoot, defineService, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { PO_HOST_PROCESS_CONTRACT, PO_HOST_RUNTIME_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_MCP_CONNECTIONS_CONTRACT, type PoMcpConnectionsService } from '@agimon-ai/po-session/mcpOutbound';
import { Effect } from 'effect';

import { WorkspaceEngine } from '../../../../services/workspaceEngine';
import { buildMcpServerRoot, sessionPublications } from './_lib/serverRoot';

const ROOT_ID = '@agimon-ai/po-mcp/session';

// Lazy: the activity reads the root this file defines, so it suspends until the root is built.
const mcpActivity = defineActivity(
  Effect.suspend((): Effect.Effect<PoHeadlessActivity, never, PoRootIdentity<typeof ROOT_ID>> =>
    Effect.map(mcpSessionRoot.tag, (root) => root.activity),
  ),
);

const connections = defineService(
  PO_MCP_CONNECTIONS_CONTRACT,
  Effect.suspend((): Effect.Effect<PoMcpConnectionsService, never, PoRootIdentity<typeof ROOT_ID>> =>
    Effect.map(mcpSessionRoot.tag, (root) => root.privateConnections),
  ),
);

const mcpSessionRoot = defineRoot(buildMcpServerRoot, {
  id: ROOT_ID,
  exclusive: true,
  inject: [WorkspaceEngine],
  optionalHostCapabilities: [PO_HOST_PROCESS_CONTRACT, PO_HOST_RUNTIME_CONTRACT],
  services: [connections],
  publishes: sessionPublications,
  activities: [mcpActivity],
});

export default mcpSessionRoot;
