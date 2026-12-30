import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

import { PO_MCP_PROJECTION_RESOLVER_CONTRACT } from '../../../../../schemas/mcpProjectionResolver';

/** The session root implements it through `services`. */
export default defineServiceContract(PO_MCP_PROJECTION_RESOLVER_CONTRACT);
