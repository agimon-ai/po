import {
  PO_MCP_PROJECTION_RESOLVER_SERVICE,
  type PoMcpProjectionResolverService,
} from '@agimon-ai/po-core/mcpProjection';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

// ponytail: po-core exports only the service name and po-domain (the provider) keeps the contract in its own
// schemas, which po-mcp does not depend on. This mirrors that key by id; import po-core's once it defines one.
/** Stages the selected domains' plugin MCP servers for a session. */
export const PO_MCP_PROJECTION_RESOLVER_CONTRACT = defineServiceContract<PoMcpProjectionResolverService>()(
  PO_MCP_PROJECTION_RESOLVER_SERVICE,
  {
    scope: 'session',
    description:
      "Resolve the MCP projection for a set of domains and session plugins from the repository's domains.yaml.",
  },
);
