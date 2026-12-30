import { PO_MCP_PROJECTION_SERVICE, type PoMcpProjectionService } from '@agimon-ai/po-contract/mcpProjection';

import { defineServiceContract } from './serverScope';

export type {
  DisabledPoMcpProjectionInput,
  PoMcpAgentPluginProjectionSource,
  PoMcpNativeProjectionSource,
  PoMcpProjection,
  PoMcpProjectionAllowlist,
  PoMcpProjectionResolverService,
  PoMcpProjectionService,
  PoMcpProjectionServiceInput,
  PoMcpProjectionSource,
  PoMcpProjectionSourceFormat,
} from '@agimon-ai/po-contract/mcpProjection';
export {
  AGENT_PLUGIN_MCP_SCHEMA_URL,
  createDisabledPoMcpProjection,
  createPoMcpProjectionService,
  isPoMcpProjection,
  PO_MCP_PROJECTION_RESOLVER_SERVICE,
  PO_MCP_PROJECTION_SERVICE,
  PO_MCP_PROJECTION_VERSION,
  PO_USER_MCP_CONFIG_FILE,
  PoMcpAgentPluginProjectionSourceSchema,
  PoMcpNativeProjectionSourceSchema,
  PoMcpProjectionAllowlistSchema,
  PoMcpProjectionSchema,
  PoMcpProjectionSourceSchema,
} from '@agimon-ai/po-contract/mcpProjection';

export const PO_MCP_PROJECTION_CONTRACT = defineServiceContract<PoMcpProjectionService>()(PO_MCP_PROJECTION_SERVICE, {
  scope: 'session',
  description: 'Read the immutable MCP server projection resolved for a session.',
});
